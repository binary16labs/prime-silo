const fs = require("fs");
const os = require("os");
const path = require("path");
const readline = require("readline");
const crypto = require("crypto");

// Load central configuration contract
const { config, dataDir } = require("../lib/config");
const store = require("../lib/entity_store");
const rehome = require("../lib/rehome");

function getAntigravityDirs() {
  if (process.env.MEM0RAY_ANTIGRAVITY_DIR) {
    return process.env.MEM0RAY_ANTIGRAVITY_DIR.split(";")
      .map((p) => p.trim())
      .filter(Boolean);
  }
  return config.ANTIGRAVITY_BRAIN_DIRS || [];
}

const DATA_DIR = dataDir;
const ENTITIES_DIR = path.join(DATA_DIR, "entities");
const INDEX_FILE = path.join(DATA_DIR, "index.json");

function loadIndex() {
  if (fs.existsSync(INDEX_FILE)) return JSON.parse(fs.readFileSync(INDEX_FILE, "utf-8"));
  return {
    claude_last_sync_timestamp: 0,
    antigravity_last_sync_timestamp: 0,
    sessions: [],
    artifacts: []
  };
}

function saveIndex(index) {
  fs.writeFileSync(INDEX_FILE, JSON.stringify(index, null, 2));
}

function saveEntity(entity, overwrite = false, { deferTouch = false } = {}) {
  const file = path.join(ENTITIES_DIR, `${entity.id}.json`);
  const existed = fs.existsSync(file);
  if (!overwrite && existed) return false;
  fs.writeFileSync(file, JSON.stringify(entity, null, 2));
  if (!deferTouch) store.recordTouched(entity.id);
  return !existed;
}

function rollbackCreated(ids) {
  for (const id of ids || []) {
    try {
      fs.unlinkSync(path.join(ENTITIES_DIR, `${id}.json`));
    } catch {
      /* already gone */
    }
  }
}

function hash(str) {
  return crypto.createHash("md5").update(str).digest("hex");
}

function updateParentChild(parentId, childId, { deferTouch = false } = {}) {
  if (parentId === childId) return;
  const parentFile = path.join(ENTITIES_DIR, `${parentId}.json`);
  if (!fs.existsSync(parentFile)) return;
  const parent = JSON.parse(fs.readFileSync(parentFile, "utf-8"));
  if (!parent.children_ids) parent.children_ids = [];
  if (!parent.children_ids.includes(childId)) {
    parent.children_ids.push(childId);
    saveEntity(parent, true, { deferTouch }); // Force overwrite for parent update
  }
}

// Extract a title from the transcript — the first USER_INPUT
function extractTranscriptTitle(filePath) {
  try {
    const content = fs.readFileSync(filePath, "utf-8");
    const lines = content.split("\n");
    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        const entry = JSON.parse(line);
        if (entry.type === "USER_INPUT" && entry.content) {
          // Strip XML-like tags and markdown
          const clean = entry.content
            .replace(/<[^>]+>/g, "")
            .replace(/[#*\-_`]/g, "")
            .replace(/\s+/g, " ")
            .trim();
          if (clean.length > 5) return clean.substring(0, 80) + (clean.length > 80 ? "…" : "");
        }
      } catch {
        continue;
      }
    }
  } catch {
    /* ignore */
  }
  return null;
}

async function parseTranscript(
  filePath,
  sessionUUID,
  { deferSessionAttach = false, createdIds = [] } = {}
) {
  const fileStream = fs.createReadStream(filePath);
  const rl = readline.createInterface({ input: fileStream, crlfDelay: Infinity });
  let streamError = null;
  fileStream.on("error", (err) => {
    streamError = err;
    rl.close();
  });
  let lastNodeId = sessionUUID;
  let nodesProcessed = 0;
  let tokens = 0;
  let projectName = null;
  let lineIndex = 0;
  let validLines = 0;
  let parseErrors = 0;
  const rootChildren = [];

  const attachEvent = (entity, parentId) => {
    const created = saveEntity(entity, false, { deferTouch: deferSessionAttach });
    if (created) createdIds.push(entity.id);
    if (deferSessionAttach && parentId === sessionUUID) {
      if (!rootChildren.includes(entity.id)) rootChildren.push(entity.id);
    } else {
      updateParentChild(parentId, entity.id, { deferTouch: deferSessionAttach });
    }
  };

  try {
    for await (const line of rl) {
      if (!line.trim()) continue;
      lineIndex++;
      try {
        const entry = JSON.parse(line);
        validLines++;
        const id = hash(filePath + lineIndex);

        if (entry.usage)
          tokens += (entry.usage.input_tokens || 0) + (entry.usage.output_tokens || 0);
        if (entry.tokens) tokens += entry.tokens;
        if (!projectName) {
          if (entry.workspaceUris && entry.workspaceUris.length > 0) {
            projectName = path.basename(entry.workspaceUris[0].replace("file:///", ""));
          } else if (entry.content) {
            const cwdMatch = entry.content.match(/CWD:\s*([^\r\n]+)/);
            if (cwdMatch) {
              const cwdPath = cwdMatch[1].trim().replace(/^['"]|['"]$/g, "");
              projectName = path.basename(cwdPath.replace(/\\/g, "/"));
            }
          }
        }

        const timestamp = new Date(entry.created_at || entry.timestamp || Date.now()).getTime();

        if (entry.type === "USER_INPUT") {
          const content = (entry.content || "").replace(/<[^>]+>/g, "").trim();
          attachEvent(
            {
              id,
              type: "User Input",
              agent: "Antigravity",
              timestamp,
              content,
              metadata: { stepIndex: entry.step_index, status: entry.status },
              parent_id: lastNodeId,
              children_ids: []
            },
            lastNodeId
          );
          lastNodeId = id;
          nodesProcessed++;
        } else if (entry.type === "PLANNER_RESPONSE") {
          const content = (entry.thinking || entry.content || "").substring(0, 2000);
          attachEvent(
            {
              id,
              type: "Thought",
              agent: "Antigravity",
              timestamp,
              content,
              metadata: { stepIndex: entry.step_index, status: entry.status },
              parent_id: lastNodeId,
              children_ids: []
            },
            lastNodeId
          );
          lastNodeId = id;
          nodesProcessed++;

          if (entry.tool_calls && entry.tool_calls.length > 0) {
            for (let ti = 0; ti < entry.tool_calls.length; ti++) {
              const tool = entry.tool_calls[ti];
              const toolId = hash(filePath + lineIndex + "tool" + ti);

              let toolFileName = null;
              let toolFilePath = null;
              let rawPath =
                tool.TargetFile ||
                tool.file_path ||
                tool.AbsolutePath ||
                tool.CommandLine ||
                (tool.args &&
                  (tool.args.TargetFile ||
                    tool.args.AbsolutePath ||
                    tool.args.DirectoryPath ||
                    tool.args.Url));
              if (typeof rawPath === "string") {
                rawPath = rawPath.trim().replace(/^["']|["']$/g, "");
                toolFilePath = rawPath;
                toolFileName = path.basename(rawPath.replace(/\\/g, "/"));
              }

              attachEvent(
                {
                  id: toolId,
                  type: "Tool Call",
                  agent: "Antigravity",
                  timestamp,
                  content: JSON.stringify(tool, null, 2).substring(0, 1500),
                  metadata: {
                    toolName: tool.toolSummary || tool.name || "unknown",
                    fileName: toolFileName,
                    filePath: toolFilePath
                  },
                  parent_id: lastNodeId,
                  children_ids: []
                },
                lastNodeId
              );
              lastNodeId = toolId;
              nodesProcessed++;
            }
          }
        } else if (
          [
            "LIST_DIRECTORY",
            "VIEW_FILE",
            "CODE_ACTION",
            "RUN_COMMAND",
            "GREP_SEARCH",
            "SEARCH_WEB",
            "INVOKE_SUBAGENT",
            "GENERIC",
            "ERROR_MESSAGE"
          ].includes(entry.type) ||
          entry.type.endsWith("_MESSAGE") ||
          entry.type === "TOOL_RESULT"
        ) {
          const content = (entry.content || "").substring(0, 2000);
          attachEvent(
            {
              id,
              type: "Tool Result",
              agent: "Antigravity",
              timestamp,
              content,
              metadata: { stepIndex: entry.step_index, status: entry.status },
              parent_id: lastNodeId,
              children_ids: []
            },
            lastNodeId
          );
          lastNodeId = id;
          nodesProcessed++;
        }
      } catch {
        parseErrors++;
      }
    }
  } finally {
    rl.close();
    fileStream.destroy();
  }
  if (streamError) throw streamError;
  return { nodesProcessed, tokens, projectName, rootChildren, createdIds, validLines, parseErrors };
}

function parseArtifacts(sessionDir, sessionUUID, lastSyncTime) {
  if (!fs.existsSync(sessionDir)) return 0;
  let count = 0;
  const files = fs.readdirSync(sessionDir);

  for (const file of files) {
    if (!file.endsWith(".md")) continue;
    const fullPath = path.join(sessionDir, file);
    let stats;
    try {
      stats = fs.statSync(fullPath);
    } catch {
      continue;
    }
    if (stats.mtimeMs <= lastSyncTime) continue;

    const content = fs.readFileSync(fullPath, "utf-8").substring(0, 3000);
    const artifactId = hash(fullPath);

    saveEntity(
      {
        id: artifactId,
        type: "Artifact",
        agent: "Antigravity",
        timestamp: stats.mtimeMs,
        content,
        metadata: { fileName: file, filePath: fullPath },
        parent_id: sessionUUID,
        children_ids: []
      },
      true
    );
    updateParentChild(sessionUUID, artifactId);
    count++;
  }
  return count;
}

const SYNC_BUFFER_MS = 5 * 60 * 1000; // 5 minutes overlap to prevent write buffering race conditions

async function syncAntigravity() {
  console.log("[Antigravity Sync] Starting...");
  const index = loadIndex();
  const newSyncTime = Date.now();
  const startTouched = store.touchedCount();
  let totalNodes = 0,
    totalArtifacts = 0;

  for (const baseDir of getAntigravityDirs()) {
    if (!fs.existsSync(baseDir)) {
      continue;
    }

    const sessions = fs.readdirSync(baseDir);
    for (const sessionFolder of sessions) {
      const sessionPath = path.join(baseDir, sessionFolder);
      let stat;
      try {
        stat = fs.statSync(sessionPath);
      } catch {
        continue;
      }
      if (!stat.isDirectory()) continue;

      const sessionUUID = hash(sessionFolder);
      let transcriptPath = path.join(sessionPath, ".system_generated", "logs", "transcript.jsonl");
      if (!fs.existsSync(transcriptPath)) {
        const altTranscript = path.join(
          sessionPath,
          ".system_generated",
          "logs",
          "transcript_full.jsonl"
        );
        if (fs.existsSync(altTranscript)) {
          transcriptPath = altTranscript;
        }
      }

      const existingFile = path.join(ENTITIES_DIR, `${sessionUUID}.json`);

      // T-064: the same session folder seen somewhere else (backup, satellite ingest, the other
      // machine). A bigger copy re-homes the session and replaces its events; a copy that is not
      // bigger is skipped. Before this, every new place appended a second timeline.
      let existingEntity = null;
      try {
        existingEntity = JSON.parse(fs.readFileSync(existingFile, "utf-8"));
      } catch {
        /* new session */
      }
      const agHome = rehome.decideAntigravityHome({
        existing: existingEntity,
        sessionPath,
        transcriptPath
      });
      if (agHome === "skip-copy") continue;
      const rehomed = agHome === "rehome";

      let isNew = !index.sessions.includes(sessionUUID) || !fs.existsSync(existingFile);
      let tStats;
      let shouldParseTranscript = false;

      if (fs.existsSync(transcriptPath)) {
        try {
          tStats = fs.statSync(transcriptPath);
          shouldParseTranscript =
            rehomed ||
            tStats.mtimeMs > (index.antigravity_last_sync_timestamp || 0) - SYNC_BUFFER_MS ||
            !fs.existsSync(existingFile);
        } catch {
          if (rehomed) continue;
        }
      } else if (rehomed) {
        continue;
      }

      if (shouldParseTranscript || isNew) {
        // T-511 / H6: parse the new copy BEFORE removing old events or advancing transcriptBytes.
        const createdIds = [];
        let result = {
          nodesProcessed: 0,
          tokens: 0,
          projectName: null,
          rootChildren: [],
          createdIds,
          validLines: 0,
          parseErrors: 0
        };
        if (shouldParseTranscript) {
          console.log(`[Antigravity Sync] Parsing transcript: ${sessionFolder.substring(0, 8)}`);
          try {
            result = await parseTranscript(transcriptPath, sessionUUID, {
              deferSessionAttach: true,
              createdIds
            });
          } catch (err) {
            rollbackCreated(createdIds);
            console.warn(
              `[Antigravity Sync] Failed to parse transcript ${sessionFolder.substring(0, 8)}: ${err.message}`
            );
            continue;
          }
          if (
            rehomed &&
            result.nodesProcessed === 0 &&
            ((existingEntity && (existingEntity.children_ids || []).length > 0) ||
              result.parseErrors > 0)
          ) {
            rollbackCreated(createdIds);
            console.warn(
              `[Antigravity Sync] Re-home ${sessionFolder.substring(0, 8)} aborted: new copy produced 0 events; keeping old home`
            );
            continue;
          }
        }

        if (rehomed) {
          const replaced = rehome.replaceEvents(
            ENTITIES_DIR,
            sessionUUID,
            (id) => store.recordTouched(id),
            { keepIds: new Set(createdIds) }
          );
          console.log(
            `[Antigravity Sync] Re-home ${sessionFolder.substring(0, 8)}: a bigger copy was found; ${replaced} old events replaced`
          );
        }

        const title = fs.existsSync(transcriptPath)
          ? extractTranscriptTitle(transcriptPath) || `Antigravity ${sessionFolder.substring(0, 8)}`
          : `Antigravity ${sessionFolder.substring(0, 8)}`;

        const existingSession = existingEntity || { children_ids: [], metadata: {} };
        const sessionTimestamp = tStats ? tStats.mtimeMs : stat.mtimeMs;
        const finalChildren = rehomed
          ? result.rootChildren
          : Array.from(new Set([...(existingSession.children_ids || []), ...result.rootChildren]));

        saveEntity(
          {
            id: sessionUUID,
            type: "Session",
            agent: "Antigravity",
            timestamp: Math.max(sessionTimestamp, existingSession.timestamp || 0),
            content: title,
            metadata: {
              ...existingSession.metadata,
              sessionPath,
              transcriptPath,
              transcriptBytes: rehome.fileBytes(transcriptPath),
              ...(result.projectName ? { project: result.projectName } : {}),
              ...(result.tokens ? { tokens: result.tokens } : {}),
              ...(rehomed
                ? {
                    homes: rehome.withHome(
                      existingSession.metadata.homes,
                      existingSession.metadata.sessionPath
                    )
                  }
                : {})
            },
            parent_id: null,
            children_ids: finalChildren
          },
          true
        ); // Commit session only after parse succeeds
        for (const id of createdIds) store.recordTouched(id);
        totalNodes += result.nodesProcessed;

        if (isNew) {
          index.sessions.push(sessionUUID);
        }
      }

      // Parse artifacts
      totalArtifacts += parseArtifacts(
        sessionPath,
        sessionUUID,
        rehomed ? 0 : (index.antigravity_last_sync_timestamp || 0) - SYNC_BUFFER_MS
      );
    }
  }

  if (store.touchedCount() > startTouched) {
    index.antigravity_last_sync_timestamp = newSyncTime;
    saveIndex(index);
  }
  console.log(`[Antigravity Sync] Done. ${totalNodes} nodes, ${totalArtifacts} artifacts.`);
}

module.exports = { syncAntigravity };
