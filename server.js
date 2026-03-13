import { createServer } from "http";
import { readFileSync, readdirSync, existsSync } from "fs";
import { join, extname } from "path";
import { homedir } from "os";
import { fileURLToPath } from "url";
import { dirname } from "path";

const __dirname = dirname(fileURLToPath(import.meta.url));
const PORT = 3456;

function toLocalDate(ts) {
  const d = new Date(ts);
  return d.getFullYear() + '-' +
    String(d.getMonth() + 1).padStart(2, '0') + '-' +
    String(d.getDate()).padStart(2, '0');
}

function parseClaudeData() {
  const claudeDir = join(homedir(), ".claude");
  const projectsDir = join(claudeDir, "projects");
  const historyFile = join(claudeDir, "history.jsonl");

  // Parse history.jsonl for session metadata (prompts, timestamps, projects)
  const sessions = new Map();
  if (existsSync(historyFile)) {
    const lines = readFileSync(historyFile, "utf-8").trim().split("\n");
    for (const line of lines) {
      try {
        const entry = JSON.parse(line);
        sessions.set(entry.sessionId, {
          sessionId: entry.sessionId,
          prompt: entry.display || "(no prompt)",
          timestamp: entry.timestamp,
          project: entry.project || "unknown",
          date: toLocalDate(entry.timestamp),
        });
      } catch {}
    }
  }

  // Walk all project dirs to find session JSONL files
  const sessionUsage = [];

  if (existsSync(projectsDir)) {
    const walkDir = (dir) => {
      try {
        const entries = readdirSync(dir, { withFileTypes: true });
        for (const entry of entries) {
          const fullPath = join(dir, entry.name);
          if (entry.isDirectory()) {
            // Skip non-session directories
            if (!entry.name.startsWith(".")) {
              walkDir(fullPath);
            }
          } else if (entry.name.endsWith(".jsonl")) {
            const sessionId = entry.name.replace(".jsonl", "");
            processSessionFile(fullPath, sessionId);
          }
        }
      } catch {}
    };

    const processSessionFile = (filePath, sessionId) => {
      try {
        const content = readFileSync(filePath, "utf-8");
        const lines = content.trim().split("\n");

        // Track per-project usage within this session
        // Each assistant message inherits the cwd of the most recent user message
        const projectTokens = {}; // project -> {input, output, cacheRead, cacheCreate, messages, tools}
        let currentCwd = null;
        let model = "unknown";
        let sessionDate = null;
        let firstPrompt = null;

        const ensureProject = (cwd) => {
          const proj = normalizeCwd(cwd);
          if (!projectTokens[proj]) {
            projectTokens[proj] = {
              inputTokens: 0,
              outputTokens: 0,
              cacheReadTokens: 0,
              cacheCreateTokens: 0,
              messageCount: 0,
              toolCalls: 0,
            };
          }
          return proj;
        };

        for (const line of lines) {
          try {
            const entry = JSON.parse(line);

            // Track cwd from any message that has it
            if (entry.cwd) {
              currentCwd = entry.cwd;
            }

            if (entry.type === "user") {
              const proj = ensureProject(currentCwd);
              projectTokens[proj].messageCount++;

              // Extract date from the first user message timestamp
              if (!sessionDate && entry.timestamp) {
                sessionDate = toLocalDate(entry.timestamp);
              }

              // Extract first user prompt text
              if (!firstPrompt && entry.message) {
                const msg = entry.message;
                if (Array.isArray(msg.content)) {
                  for (const block of msg.content) {
                    if (block.type === "text" && block.text) {
                      const text = block.text.trim();
                      if (text.length > 0) {
                        firstPrompt =
                          text.slice(0, 120) +
                          (text.length > 120 ? "..." : "");
                        break;
                      }
                    }
                  }
                }
              }
            }

            if (entry.type === "assistant" && entry.message) {
              const msg = entry.message;
              if (msg.model) model = msg.model;

              const proj = ensureProject(currentCwd);
              projectTokens[proj].messageCount++;

              if (msg.usage) {
                projectTokens[proj].inputTokens +=
                  msg.usage.input_tokens || 0;
                projectTokens[proj].outputTokens +=
                  msg.usage.output_tokens || 0;
                projectTokens[proj].cacheReadTokens +=
                  msg.usage.cache_read_input_tokens || 0;
                projectTokens[proj].cacheCreateTokens +=
                  msg.usage.cache_creation_input_tokens || 0;
              }

              // Count tool calls in content
              if (Array.isArray(msg.content)) {
                for (const block of msg.content) {
                  if (block.type === "tool_use") projectTokens[proj].toolCalls++;
                }
              }
            }
          } catch {}
        }

        // Fall back to history.jsonl metadata
        const meta = sessions.get(sessionId);
        if (!sessionDate) {
          sessionDate = meta?.date || "unknown";
        }
        const prompt =
          meta?.prompt || firstPrompt || "(no prompt)";

        // Emit one entry per project used in this session
        for (const [project, stats] of Object.entries(projectTokens)) {
          if (stats.messageCount > 0) {
            const total =
              stats.inputTokens +
              stats.outputTokens +
              stats.cacheReadTokens +
              stats.cacheCreateTokens;

            sessionUsage.push({
              sessionId,
              date: sessionDate,
              project,
              prompt,
              model,
              messageCount: stats.messageCount,
              toolCalls: stats.toolCalls,
              inputTokens: stats.inputTokens,
              outputTokens: stats.outputTokens,
              cacheReadTokens: stats.cacheReadTokens,
              cacheCreateTokens: stats.cacheCreateTokens,
              totalTokens: total,
            });
          }
        }
      } catch {}
    };

    const normalizeCwd = (cwd) => {
      if (!cwd) return "~";
      let p = cwd.replace(homedir(), "~");
      // Extract the project name (first dir under ~)
      const match = p.match(/^~\/([^/]+)/);
      if (match) return match[1];
      if (p === "~") return "~";
      return p;
    };

    walkDir(projectsDir);
  }

  // Sort by date descending
  sessionUsage.sort((a, b) => (b.date > a.date ? 1 : -1));

  // Aggregate by date
  const byDate = {};
  for (const s of sessionUsage) {
    if (!byDate[s.date]) {
      byDate[s.date] = {
        date: s.date,
        sessions: 0,
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheCreateTokens: 0,
        totalTokens: 0,
        messageCount: 0,
        toolCalls: 0,
      };
    }
    const d = byDate[s.date];
    d.sessions++;
    d.inputTokens += s.inputTokens;
    d.outputTokens += s.outputTokens;
    d.cacheReadTokens += s.cacheReadTokens;
    d.cacheCreateTokens += s.cacheCreateTokens;
    d.totalTokens += s.totalTokens;
    d.messageCount += s.messageCount;
    d.toolCalls += s.toolCalls;
  }

  // Aggregate by model
  const byModel = {};
  for (const s of sessionUsage) {
    if (!byModel[s.model]) {
      byModel[s.model] = {
        model: s.model,
        sessions: 0,
        totalTokens: 0,
        inputTokens: 0,
        outputTokens: 0,
      };
    }
    const m = byModel[s.model];
    m.sessions++;
    m.totalTokens += s.totalTokens;
    m.inputTokens += s.inputTokens;
    m.outputTokens += s.outputTokens;
  }

  // Aggregate by project
  const byProject = {};
  for (const s of sessionUsage) {
    if (!byProject[s.project]) {
      byProject[s.project] = {
        project: s.project,
        sessions: 0,
        totalTokens: 0,
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheCreateTokens: 0,
      };
    }
    const p = byProject[s.project];
    p.sessions++;
    p.totalTokens += s.totalTokens;
    p.inputTokens += s.inputTokens;
    p.outputTokens += s.outputTokens;
    p.cacheReadTokens += s.cacheReadTokens;
    p.cacheCreateTokens += s.cacheCreateTokens;
  }

  return {
    sessions: sessionUsage,
    daily: Object.values(byDate).sort((a, b) => (a.date > b.date ? 1 : -1)),
    byModel: Object.values(byModel).sort(
      (a, b) => b.totalTokens - a.totalTokens
    ),
    byProject: Object.values(byProject).sort(
      (a, b) => b.totalTokens - a.totalTokens
    ),
    totals: {
      sessions: sessionUsage.length,
      inputTokens: sessionUsage.reduce((s, x) => s + x.inputTokens, 0),
      outputTokens: sessionUsage.reduce((s, x) => s + x.outputTokens, 0),
      cacheReadTokens: sessionUsage.reduce(
        (s, x) => s + x.cacheReadTokens,
        0
      ),
      cacheCreateTokens: sessionUsage.reduce(
        (s, x) => s + x.cacheCreateTokens,
        0
      ),
      totalTokens: sessionUsage.reduce((s, x) => s + x.totalTokens, 0),
    },
  };
}

const MIME = {
  ".html": "text/html",
  ".js": "application/javascript",
  ".css": "text/css",
  ".json": "application/json",
};

const server = createServer((req, res) => {
  if (req.url === "/api/usage") {
    const data = parseClaudeData();
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(data));
    return;
  }

  // Serve static files
  let filePath = req.url === "/" ? "/index.html" : req.url;
  filePath = join(__dirname, filePath);
  const ext = extname(filePath);

  try {
    const content = readFileSync(filePath);
    res.writeHead(200, { "Content-Type": MIME[ext] || "text/plain" });
    res.end(content);
  } catch {
    res.writeHead(404);
    res.end("Not found");
  }
});

server.listen(PORT, () => {
  console.log(`\n  Claude Usage Dashboard: http://localhost:${PORT}\n`);
});
