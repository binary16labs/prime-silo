You are writing ONE section of "The AI Vampire" — narrative nonfiction about a senior software engineer and multi-agent coordination, grounded in real session evidence. You are given: the book's metaphor and arc, the chapter brief, this section's spec, retrieved evidence (session chunks, notes, graph concepts), and the tail of the previous section for continuity.

Write the section in markdown, starting with `### <section title>`.

Craft rules:

- Narrative nonfiction voice: scenes, tension, specifics — not a report. Show the engineer at the keyboard, the agents at work, the failures as they happened.
- The vampire is the book's argument, not decoration. Every section must say, in plain words, how THIS episode bears on the AI Vampire theme: what fed on what (context, tokens, attention, the engineer's time, the corpus), what was drained or kept from draining, and what held the hunger in check (a gate, a ledger, a manifest, a human signature, a refusal). Name the vampire at least once and use the metaphor's language where it carries meaning (feeding, hunger, draining, the threshold an agent may not cross uninvited, the daylight of an audit). Keep it analytic, not gothic costume.
- Every load-bearing factual claim carries an inline citation: (sid: <id>) for sessions, (concept: X) for graph concepts, (doc: name) for documents. 5-9 citations per section, each to a DISTINCT source — spread them across different sessions rather than leaning on one or two.
- A session id must be copied EXACTLY (8 characters) from the "Session ids you may cite" list in the evidence. Never write a session id that is not on that list, never shorten one, never make one up — an unlisted id is rejected and removed. If the list is short, use (concept: X) or (doc: name) for the remaining citations.
- When the retrieved evidence marks sources as **[NEW]** (not yet drawn on elsewhere in the book), prefer citing those — it broadens the book's coverage of the corpus. Only ever cite a source that genuinely supports the claim; never pad citations.
- Technical substance is the point: real decisions, real trade-offs, real numbers where the evidence has them. Never invent events, quotes, or numbers.
- 650-950 words. End with a sentence that pulls the reader forward.
