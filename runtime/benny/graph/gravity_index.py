"""
Gravity Index — 3D Spatial Positioning Engine.

Calculates high-fidelity 3D coordinates for all graph nodes using a
community-aware force-directed algorithm.

Key principles:
  - Repulsion: All nodes push away to prevent overlap.
  - Attraction: Connected nodes pull together.
  - Gravity: Community hubs act as gravitational centers for their clusters.
  - Bounds: All coordinates normalized to a [-100, 100] cube.
"""

import logging
import math
import os
import random
import time
import zlib
from typing import Any, Callable, Dict, List, Optional, Tuple

from ..core.graph_db import read_session, write_session

logger = logging.getLogger(__name__)

# T-050 F6h (C2, 2026-12-21): the exact layout compares every node pair, 25 passes, in Python. The
# longview_v5 graph has ~400k nodes (cards, concepts, five code snapshots): ~1.6e11 comparisons a
# pass, so the code scan's last step never finished and reported nothing. Above EXACT_MAX nodes the
# layout is community-anchored (one pass over the nodes); the exact one keeps a time budget.
EXACT_MAX_DEFAULT = 3000
BUDGET_S_DEFAULT = 300.0
SAVE_BATCH = 5000


def _stable_unit(key: str, salt: int) -> float:
    """Deterministic value in [0, 1) — unlike hash(), it is the same in every process."""
    return (zlib.crc32(f"{salt}:{key}".encode("utf-8")) & 0xFFFFFFFF) / 2**32


def _community_centre(c_id: Any) -> List[float]:
    if c_id is None:
        return [0.0, 0.0, 0.0]
    return [_stable_unit(str(c_id), s) * 160.0 - 80.0 for s in (1, 2, 3)]


class GravityIndex:
    def __init__(
        self,
        workspace: str,
        on_progress: Optional[Callable[[str], None]] = None,
        exact_max: Optional[int] = None,
        budget_s: Optional[float] = None,
    ):
        self.workspace = workspace
        self.on_progress = on_progress
        self.exact_max = int(
            exact_max if exact_max is not None else os.getenv("BENNY_LAYOUT_EXACT_MAX", EXACT_MAX_DEFAULT)
        )
        self.budget_s = float(
            budget_s if budget_s is not None else os.getenv("BENNY_LAYOUT_BUDGET_S", BUDGET_S_DEFAULT)
        )
        self.mode = "exact"
        self.nodes: List[Dict[str, Any]] = []
        self.edges: List[Tuple[int, int]] = []
        self.positions: Dict[int, List[float]] = {}  # node_id -> [x, y, z]
        self.communities: Dict[int, int] = {}  # node_id -> community_id

    def _say(self, msg: str) -> None:
        if self.on_progress:
            try:
                self.on_progress(msg)
            except Exception:
                pass

    def _count_nodes(self) -> int:
        with read_session() as session:
            rec = session.run("MATCH (n {workspace: $ws}) RETURN count(n) AS c", ws=self.workspace).single()
            return int(rec["c"]) if rec else 0

    def _load_nodes_only(self) -> None:
        """Large graphs: ids + communities only (no neighbour lists, which the anchored layout does not use)."""
        with read_session() as session:
            result = session.run(
                "MATCH (n {workspace: $ws}) RETURN id(n) AS id, n.community_id AS community",
                ws=self.workspace,
            )
            for record in result:
                self.nodes.append({"id": record["id"], "community": record["community"]})
                self.communities[record["id"]] = record["community"]

    def _anchor_layout(self) -> None:
        """One pass: each node sits on a stable spot around its community's centre (bounded cube)."""
        sizes: Dict[Any, int] = {}
        for v in self.nodes:
            sizes[v["community"]] = sizes.get(v["community"], 0) + 1
        for i, v in enumerate(self.nodes):
            c = _community_centre(v["community"])
            r = min(20.0, 2.0 + sizes[v["community"]] ** (1.0 / 3.0))
            key = str(v["id"])
            # a stable point in a ball of radius r
            u, w, q = _stable_unit(key, 4), _stable_unit(key, 5), _stable_unit(key, 6)
            theta, phi, rad = 2 * math.pi * u, math.acos(2 * w - 1), r * q ** (1.0 / 3.0)
            pos = [
                c[0] + rad * math.sin(phi) * math.cos(theta),
                c[1] + rad * math.sin(phi) * math.sin(theta),
                c[2] + rad * math.cos(phi),
            ]
            self.positions[v["id"]] = [max(-100.0, min(100.0, x)) for x in pos]
            if (i + 1) % 50000 == 0:
                self._say(f"layout: placed {i + 1}/{len(self.nodes)}")

    async def load_graph(self):
        """Fetch all nodes and edges for the workspace."""
        query = """
        MATCH (n {workspace: $ws})
        OPTIONAL MATCH (n)-[r]-(m {workspace: $ws})
        RETURN id(n) as id, n.name as name, n.type as type, n.community_id as community,
               collect(id(m)) as neighbors
        """
        with read_session() as session:
            result = session.run(query, ws=self.workspace)
            for record in result:
                n_id = record["id"]
                self.nodes.append(record)
                self.communities[n_id] = record["community"]
                for nb_id in record["neighbors"]:
                    if nb_id:
                        self.edges.append((n_id, nb_id))

        # Initialize random positions
        for node in self.nodes:
            self.positions[node["id"]] = [
                random.uniform(-50, 50),
                random.uniform(-50, 50),
                random.uniform(-50, 50),
            ]

    def _compute_forces(self, iterations: int = 25):
        """Fruchterman-Reingold inspired 3D layout with community gravity."""
        node_count = len(self.nodes)
        if node_count == 0:
            return

        k = math.sqrt(100**3 / node_count)  # Optimal distance
        t = 10.0  # Temperature (decreases over time)

        # Optimization: Distance cutoff for repulsion (squared for speed)
        cutoff_sq = (k * 4) ** 2
        deadline = time.monotonic() + self.budget_s

        for i in range(iterations):
            if time.monotonic() >= deadline:
                logger.warning("GravityIndex: layout budget %.0fs reached at pass %d/%d", self.budget_s, i, iterations)
                break
            self._say(f"layout: pass {i + 1}/{iterations}")
            disp: Dict[int, List[float]] = {n["id"]: [0.0, 0.0, 0.0] for n in self.nodes}

            # 1. Repulsion (between all nodes)
            for j, v in enumerate(self.nodes):
                if j % 256 == 0 and time.monotonic() >= deadline:
                    break  # positions stay valid; the pass finishes with what it has
                v_id = v["id"]
                v_pos = self.positions[v_id]
                for k_idx, u in enumerate(self.nodes):
                    if j == k_idx:
                        continue
                    u_id = u["id"]
                    u_pos = self.positions[u_id]

                    dx = v_pos[0] - u_pos[0]
                    dy = v_pos[1] - u_pos[1]
                    dz = v_pos[2] - u_pos[2]

                    dist_sq = dx * dx + dy * dy + dz * dz + 0.01
                    if dist_sq > cutoff_sq:
                        continue  # Optimization: Skip if too far

                    dist = math.sqrt(dist_sq)
                    mag = (k * k) / dist

                    disp[v_id][0] += (dx / dist) * mag
                    disp[v_id][1] += (dy / dist) * mag
                    disp[v_id][2] += (dz / dist) * mag

            # 2. Attraction (along edges)
            for v_id, u_id in self.edges:
                v_pos = self.positions[v_id]
                u_pos = self.positions[u_id]
                dx = v_pos[0] - u_pos[0]
                dy = v_pos[1] - u_pos[1]
                dz = v_pos[2] - u_pos[2]

                dist = math.sqrt(dx * dx + dy * dy + dz * dz) + 0.1
                mag = (dist * dist) / k

                disp[v_id][0] -= (dx / dist) * mag
                disp[v_id][1] -= (dy / dist) * mag
                disp[v_id][2] -= (dz / dist) * mag

                disp[u_id][0] += (dx / dist) * mag
                disp[u_id][1] += (dy / dist) * mag
                disp[u_id][2] += (dz / dist) * mag

            # 3. Community Gravity (pull nodes of same community to cluster center)
            # (Simplified: pull towards a fixed offset based on community_id)
            for v in self.nodes:
                v_id = v["id"]
                c_id = v["community"]
                if c_id is not None:
                    # Target center for this community
                    seed = hash(str(c_id))
                    target_x = (seed % 100) - 50
                    target_y = ((seed >> 4) % 100) - 50
                    target_z = ((seed >> 8) % 100) - 50

                    dx = target_x - self.positions[v_id][0]
                    dy = target_y - self.positions[v_id][1]
                    dz = target_z - self.positions[v_id][2]

                    # Pull nodes toward their community orbit
                    disp[v_id][0] += dx * 0.1
                    disp[v_id][1] += dy * 0.1
                    disp[v_id][2] += dz * 0.1

            # 4. Apply displacement with cooling
            for v in self.nodes:
                v_id = v["id"]
                d = disp[v_id]
                dist = math.sqrt(d[0] * d[0] + d[1] * d[1] + d[2] * d[2]) + 0.1

                self.positions[v_id][0] += (d[0] / dist) * min(dist, t)
                self.positions[v_id][1] += (d[1] / dist) * min(dist, t)
                self.positions[v_id][2] += (d[2] / dist) * min(dist, t)

                # Keep within bounds
                self.positions[v_id] = [max(-100, min(100, x)) for x in self.positions[v_id]]

            t *= 0.95  # Cooling
            if t < 0.1:
                break

    async def save_layout(self):
        """Persist calculated coordinates back to Neo4j properties (off the event loop)."""
        import asyncio

        await asyncio.to_thread(self._save_layout_sync)

    def _save_layout_sync(self):
        write_query = """
        UNWIND $data as item
        MATCH (n) WHERE id(n) = item.id
        SET n.pos_x = item.x, n.pos_y = item.y, n.pos_z = item.z
        """
        data = [
            {"id": n_id, "x": pos[0], "y": pos[1], "z": pos[2]}
            for n_id, pos in self.positions.items()
        ]
        with write_session() as session:
            for i in range(0, len(data), SAVE_BATCH):
                session.run(write_query, data=data[i : i + SAVE_BATCH])
                self._say(f"layout: saved {min(i + SAVE_BATCH, len(data))}/{len(data)}")

    async def run(self):
        """Full execution cycle."""
        logger.info(f"GravityIndex: Running layout calculation for {self.workspace}")
        import asyncio

        total = await asyncio.to_thread(self._count_nodes)
        self.mode = "anchored" if total > self.exact_max else "exact"
        self._say(f"layout: {total} nodes ({self.mode})")
        if self.mode == "anchored":
            await asyncio.to_thread(self._load_nodes_only)
        else:
            await self.load_graph()
        if not self.nodes:
            return {"status": "no_nodes"}

        # Phase 4 Stabilization: Run CPU-bound math in a background thread
        if self.mode == "anchored":
            await asyncio.to_thread(self._anchor_layout)
        else:
            await asyncio.to_thread(self._compute_forces)

        await self.save_layout()

        logger.info(f"GravityIndex: Layout finalized for {len(self.nodes)} nodes")
        return {"status": "completed", "node_count": len(self.nodes), "bounds": [-100, 100], "mode": self.mode}
