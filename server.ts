/**
 * Product layer: the five tools VoiceOS's agent can see.
 *
 * Tool names here must match voiceos.integration.json exactly — the manifest is
 * what the agent routes on, this is what actually runs. All GitHub access goes
 * through githubClient.ts.
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { readFileSync } from "node:fs";
import { z } from "zod";
import {
  GitHubError,
  WRITE_TIMEOUT_MS,
  connectUrl,
  executeGitHub,
  extractList,
  log,
  resolveRepo,
} from "./githubClient.ts";
import {
  connectCard,
  glance,
  issueCreatedCard,
  mergedCard,
  notificationsCard,
  prListCard,
  prStatusCard,
  type PrRow,
} from "./cards.ts";
import { setIntegrationMark, type RenderedWidget } from "./widgetKit.ts";

const server = new McpServer({ name: "github", version: "1.0.0" });

// The GitHub mark every card header carries. Read from disk, not the network:
// a card that identifies itself shouldn't depend on connectivity at boot.
// If the file is somehow missing, the kit falls back to the accent dot.
try {
  const markBytes = readFileSync(new URL("./mark.png", import.meta.url));
  setIntegrationMark(`data:image/png;base64,${markBytes.toString("base64")}`);
} catch (error) {
  log("mark.png not loaded; cards will use the accent dot:", error);
}

/** A tool result is always JSON for the model plus a card for the user. */
function result(payload: Record<string, unknown>, card?: RenderedWidget) {
  const body = card ? { ...payload, _voiceos_glance: glance(card) } : payload;
  return { content: [{ type: "text" as const, text: JSON.stringify(body) }] };
}

/**
 * The failure policy for every tool, in one place.
 *
 * A missing connection is not an error — it's the first-run state, and the only
 * useful answer is the link that fixes it, so it renders as a card. Everything
 * else throws: the agent tells the user what failed, and nothing is fabricated.
 * The thrown message is always a clean sentence; stacks stay in stderr.
 */
async function handle(
  tool: string,
  run: () => Promise<ReturnType<typeof result>>,
): Promise<ReturnType<typeof result>> {
  try {
    return await run();
  } catch (error) {
    log(`${tool} failed:`, error);

    if (error instanceof GitHubError && error.kind === "not_connected") {
      // connectUrl can fail too (no API key, no auth config). If it does, its
      // own message is the honest thing to surface.
      const url = await connectUrl();
      return result(
        {
          connected: false,
          action_required: "connect_github",
          connect_url: url,
          message: "GitHub isn't connected yet. Open the link on the card to authorize access.",
        },
        connectCard(url),
      );
    }

    throw new Error(
      error instanceof GitHubError ? error.message : "The GitHub request failed unexpectedly.",
    );
  }
}


/* ────────────────────────── my_pull_requests ──────────────────────────
 *
 * Shape: two GitHub searches in parallel (PRs requesting my review, PRs I
 * authored), enrich the few we'll actually show with per-PR detail, map
 * GitHub's states to short spoken words, return JSON + card.
 */

/** What one search hit gives us before enrichment. */
interface SearchedPr {
  repo: string;
  number: number;
  title: string;
  url: string;
}

/** GitHub search returns issues AND PRs in one envelope; `items` is the list. */
async function searchPrs(q: string) {
  const data = await executeGitHub(
    "GITHUB_SEARCH_ISSUES_AND_PULL_REQUESTS",
    { q, per_page: 10, sort: "updated" },
  );
  const items = extractList(data, "items");
  return items.map((item) => ({
    // repository_url looks like https://api.github.com/repos/OWNER/REPO
    repo: String(item.repository_url ?? "").split("/repos/")[1] ?? "",
    number: Number(item.number ?? 0),
    title: String(item.title ?? "(untitled)"),
    url: String(item.html_url ?? ""),
  }));
}

/**
 * GitHub compresses "can this merge?" into one field, mergeable_state.
 * We translate its vocabulary into words a card can show and a voice can say.
 */
function mergeStateWords(state: string, draft: boolean): { status: string; tone: PrRow["tone"] } {
  if (draft) return { status: "draft", tone: "neutral" };
  switch (state) {
    case "clean":
      return { status: "ready", tone: "good" };
    case "unstable":
      return { status: "checks failing", tone: "bad" };
    case "dirty":
      return { status: "conflicts", tone: "bad" };
    case "blocked":
      return { status: "needs approval", tone: "neutral" };
    case "behind":
      return { status: "behind base", tone: "neutral" };
    default:
      return { status: "checking…", tone: "neutral" };
  }
}

/**
 * One extra call per shown PR. allSettled, not all: losing one PR's detail
 * (permissions, a just-deleted branch) should degrade that row to "checking…",
 * not blank the whole answer the user asked for.
 */
async function enrich(prs: SearchedPr[]): Promise<PrRow[]> {
  const settled = await Promise.allSettled(
    prs.map(async (pr) => {
      const [owner, repo] = pr.repo.split("/");
      const detail = await executeGitHub<Record<string, unknown>>("GITHUB_GET_A_PULL_REQUEST", {
        owner,
        repo,
        pull_number: pr.number,
      });
      return mergeStateWords(String(detail.mergeable_state ?? ""), Boolean(detail.draft));
    }),
  );
  return prs.map((pr, i) => {
    const state =
      settled[i].status === "fulfilled"
        ? (settled[i] as PromiseFulfilledResult<{ status: string; tone: PrRow["tone"] }>).value
        : { status: "checking…", tone: "neutral" as const };
    return { ...pr, ...state };
  });
}

/**
 * Titles, descriptions, and argument wording below are the manifest's, verbatim
 * — voiceos.integration.json is what the agent routes and fills arguments on,
 * so it is the source of truth and this file mirrors it. `scripts/tools-list.ts`
 * fails the build if the two ever drift.
 */
const repoArg = z
  .string()
  .describe("Repository name as the user said it, e.g. 'voiceos-web'. Owner prefix not required.");

server.registerTool(
  "my_pull_requests",
  {
    title: "Overview of all pull requests",
    description:
      "List open pull requests that are waiting on the user, i.e. ones requesting their review and ones they authored. Include CI and review status for each. Use when the user asks what needs their review, how their PRs are doing, or whether anything is waiting on them.",
    inputSchema: {},
  },
  async () =>
    handle("my_pull_requests", async () => {
      // Two independent questions, one wait: never pay for network calls in
      // sequence when neither depends on the other.
      const [needsReview, authored] = await Promise.all([
        searchPrs("is:pr is:open review-requested:@me"),
        searchPrs("is:pr is:open author:@me"),
      ]);

      // The card fits five rows. Review requests outrank my own PRs because
      // they block *other people* — my PRs only block me.
      const shown = [...needsReview.slice(0, 3), ...authored.slice(0, 2)];
      const rows = await enrich(shown);

      const asJson = (pr: PrRow) => ({
        repo: pr.repo,
        number: pr.number,
        title: pr.title,
        url: pr.url,
        status: pr.status,
      });
      const reviewCount = needsReview.length;

      return result(
        {
          review_requested: rows.slice(0, Math.min(3, reviewCount)).map(asJson),
          my_open_prs: rows.slice(Math.min(3, reviewCount)).map(asJson),
          counts: { review_requested: reviewCount, my_open_prs: authored.length },
          message:
            reviewCount + authored.length === 0
              ? "No open pull requests are waiting on you."
              : `${reviewCount} awaiting your review, ${authored.length} of your own open.`,
        },
        prListCard(rows, needsReview.length + authored.length),
      );
    }),
);

server.registerTool(
  "pull_request_status",
  {
    title: "Status of a specific pull request",
    description:
      "Return all information on the specific pull request that the user mentions, including each check pass/fail, who approved, and whether it can be merged. Use when the user asks if checks are passing, if a PR is approved, or if it's ready to merge.",
    inputSchema: {
      repo: repoArg,
      pull_number: z
        .number()
        .optional()
        .describe("PR number if the user said one or it's known from conversation; omit otherwise."),
    },
  },
  async (args: { repo: string; pull_number?: number }) =>
    handle("pull_request_status", async () => {
      const target = await resolveRepo(args.repo);

      // "The vibe-dj PR" carries no number. When it's missing, the most
      // recently updated open PR is the one the user means.
      let pullNumber = Number(args.pull_number ?? 0);
      if (!Number.isInteger(pullNumber) || pullNumber <= 0) {
        const open = await executeGitHub<Record<string, unknown>>("GITHUB_LIST_PULL_REQUESTS", {
          owner: target.owner,
          repo: target.repo,
          state: "open",
          sort: "updated",
          direction: "desc",
          per_page: 1,
        });
        const first = extractList(open, "pull_requests")[0];
        if (!first) {
          throw new GitHubError("not_found", `${target.fullName} has no open pull requests.`);
        }
        pullNumber = Number(first.number);
      }

      const pr = await executeGitHub<Record<string, unknown>>("GITHUB_GET_A_PULL_REQUEST", {
        owner: target.owner,
        repo: target.repo,
        pull_number: pullNumber,
      });
      const headSha = String((pr.head as Record<string, unknown> | undefined)?.sha ?? "");

      // Checks need the head commit from the call above; reviews don't — but
      // neither needs the other, so they share one wait.
      const [checksData, reviewsData] = await Promise.all([
        headSha
          ? executeGitHub<Record<string, unknown>>("GITHUB_LIST_CHECK_RUNS_FOR_A_REF", {
              owner: target.owner,
              repo: target.repo,
              ref: headSha,
              per_page: 30,
            })
          : Promise.resolve({} as Record<string, unknown>),
        executeGitHub<unknown>("GITHUB_LIST_REVIEWS_FOR_A_PULL_REQUEST", {
          owner: target.owner,
          repo: target.repo,
          pull_number: pullNumber,
        }),
      ]);

      const runs = extractList(checksData, "check_runs");
      const failed = runs.filter((r) => ["failure", "timed_out", "cancelled"].includes(String(r.conclusion)));
      const pendingRuns = runs.filter((r) => r.status !== "completed");
      const passed = runs.length - failed.length - pendingRuns.length;

      // A PR's review state is each reviewer's LATEST verdict, not every event.
      const reviewList = extractList(reviewsData, "reviews");
      const latestByUser = new Map<string, string>();
      for (const review of reviewList) {
        const who = String((review.user as Record<string, unknown> | undefined)?.login ?? "");
        const verdict = String(review.state ?? "");
        if (who && verdict !== "COMMENTED") latestByUser.set(who, verdict);
      }
      const approvedBy = [...latestByUser.entries()].filter(([, s]) => s === "APPROVED").map(([u]) => u);
      const changesBy = [...latestByUser.entries()]
        .filter(([, s]) => s === "CHANGES_REQUESTED")
        .map(([u]) => u);

      const merged = Boolean(pr.merged);
      const words = mergeStateWords(String(pr.mergeable_state ?? ""), Boolean(pr.draft));
      const headline = merged ? "merged" : String(pr.state) === "closed" ? "closed" : words.status;
      const headlineTone = merged ? ("good" as const) : words.tone;

      const checksSummary =
        runs.length === 0
          ? "none configured"
          : `${passed} passed${failed.length ? ` · ${failed.length} failed` : ""}${
              pendingRuns.length ? ` · ${pendingRuns.length} running` : ""
            }`;
      const reviewSummary =
        approvedBy.length === 0 && changesBy.length === 0
          ? "no reviews yet"
          : [
              approvedBy.length ? `${approvedBy.length} approved` : "",
              changesBy.length ? `${changesBy.length} requested changes` : "",
            ]
              .filter(Boolean)
              .join(" · ");

      return result(
        {
          repo: target.fullName,
          pull_number: pullNumber,
          title: String(pr.title ?? ""),
          author: String((pr.user as Record<string, unknown> | undefined)?.login ?? ""),
          url: String(pr.html_url ?? ""),
          state: merged ? "merged" : String(pr.state ?? "unknown"),
          summary: headline,
          checks: {
            total: runs.length,
            passed,
            failed: failed.map((r) => String(r.name)),
            running: pendingRuns.length,
          },
          reviews: { approved_by: approvedBy, changes_requested_by: changesBy },
        },
        prStatusCard({
          repo: target.repo,
          number: pullNumber,
          title: String(pr.title ?? ""),
          headline,
          headlineTone,
          pairs: [
            {
              label: "Checks",
              value: checksSummary,
              tone: failed.length ? "bad" : runs.length && !pendingRuns.length ? "good" : "neutral",
            },
            { label: "Reviews", value: reviewSummary, tone: changesBy.length ? "bad" : approvedBy.length ? "good" : "neutral" },
            { label: "Author", value: String((pr.user as Record<string, unknown> | undefined)?.login ?? "—") },
          ],
        }),
      );
    }),
);

server.registerTool(
  "list_notifications",
  {
    title: "List user's unread GitHub notifications",
    description:
      "List all unread notifications on GitHub. Use when the user asks if there are any updates or anything new on GitHub.",
    inputSchema: {},
  },
  async () =>
    handle("list_notifications", async () => {
      const data = await executeGitHub<unknown>("GITHUB_LIST_NOTIFICATIONS_FOR_THE_AUTHENTICATED_USER", {
        per_page: 15,
      });
      const items = extractList(data, "notifications");

      // GitHub's reason slugs, translated for a voice and a 20-char chip.
      const reasonWords: Record<string, string> = {
        review_requested: "review asked",
        mention: "mentioned you",
        author: "your thread",
        ci_activity: "CI",
        assign: "assigned",
        team_mention: "team mention",
        subscribed: "watching",
      };

      const notifications = items.map((item) => {
        const subject = (item.subject ?? {}) as Record<string, unknown>;
        const repository = (item.repository ?? {}) as Record<string, unknown>;
        return {
          repo: String(repository.full_name ?? ""),
          title: String(subject.title ?? "(no title)"),
          type: String(subject.type ?? ""),
          reason: String(item.reason ?? ""),
          reason_words: reasonWords[String(item.reason)] ?? String(item.reason ?? ""),
          url: String(repository.html_url ?? ""),
        };
      });

      return result(
        {
          unread: notifications.length,
          notifications,
          message:
            notifications.length === 0
              ? "No unread GitHub notifications."
              : `${notifications.length} unread notification${notifications.length === 1 ? "" : "s"}.`,
        },
        notificationsCard(
          notifications.map((n) => ({
            title: n.title,
            subtitle: n.repo,
            badge: { text: n.reason_words, tone: n.reason === "ci_activity" ? ("bad" as const) : ("accent" as const) },
            href: n.url || undefined,
          })),
          notifications.length,
        ),
      );
    }),
);

server.registerTool(
  "create_issue",
  {
    title: "File a GitHub ticket",
    description:
      "Write a ticket in the GitHub repo that the user requests. Take the raw thoughts of the user and polish them to write the content of the body of the issue and generate a title that accurately describes the issue. Use when the user asks to file, log, or write down an issue or bug.",
    inputSchema: {
      repo: repoArg,
      body: z
        .string()
        .optional()
        .describe(
          "A well-written issue body composed from the user's spoken description. The model should polish the user's raw thoughts into a clear and concise issue body that accurately describes the problem or request.",
        ),
      title: z
        .string()
        .describe(
          "The model should sum up the issue body into a well-written issue title that accurately and briefly describes the issue.",
        ),
    },
  },
  async (args: { repo: string; title: string; body?: string }) =>
    handle("create_issue", async () => {
      const title = String(args.title ?? "").trim();
      if (!title) {
        throw new GitHubError("not_found", "The issue needs a title — what should it say?");
      }

      const target = await resolveRepo(args.repo);

      const issue = await executeGitHub<Record<string, unknown>>(
        "GITHUB_CREATE_AN_ISSUE",
        {
          owner: target.owner,
          repo: target.repo,
          title,
          ...(args.body?.trim() ? { body: args.body.trim() } : {}),
        },
        { timeoutMs: WRITE_TIMEOUT_MS },
      );

      const number = Number(issue.number ?? 0);
      const url = String(issue.html_url ?? "");
      return result(
        {
          created: true,
          repo: target.fullName,
          number,
          title,
          url,
          message: `Filed issue #${number} in ${target.fullName}.`,
        },
        issueCreatedCard({ repo: target.fullName, number, title, url }),
      );
    }),
);

server.registerTool(
  "merge_pull_request",
  {
    title: "Merge pull request",
    description:
      "Merge a specific pull request number mentioned by the user to a specific repo mentioned by the user. Use when the user asks to merge a pull request (including follow-ups like 'merge it' about a PR just discussed).",
    inputSchema: {
      repo: repoArg,
      pull_number: z
        .number()
        .describe("PR number if the user said one or it's known from conversation."),
      merge_method: z
        .enum(["squash", "merge", "rebase"])
        .optional()
        .describe('How to merge. Default "squash". Only set it if the user says which one they want.'),
    },
  },
  async (args: { repo: string; pull_number: number; merge_method?: string }) =>
    handle("merge_pull_request", async () => {
      const pullNumber = Number(args.pull_number);
      if (!Number.isInteger(pullNumber) || pullNumber <= 0) {
        throw new GitHubError("not_found", "Which pull request number should I merge?");
      }

      const target = await resolveRepo(args.repo);
      const method = args.merge_method ?? "squash";

      const merged = await executeGitHub(
        "GITHUB_MERGE_A_PULL_REQUEST",
        { owner: target.owner, repo: target.repo, pull_number: pullNumber, merge_method: method },
        { timeoutMs: WRITE_TIMEOUT_MS }
      );

      return result(
        {
          merged: true,
          repo: target.fullName,
          pull_number: pullNumber,
          merge_method: method,
          sha: merged.sha ?? null,
        },
        mergedCard({ repo: target.fullName, pullNumber, method })
      )
    }),
);

await server.connect(new StdioServerTransport());
log("server started, awaiting MCP requests on stdio");  