/**
 * Every glance card this integration renders.
 *
 * Kept out of server.ts so cards can be rendered and eyeballed without booting
 * an stdio server, and so the whole integration's visual language lives in one
 * file: one accent, one header treatment, one voice.
 */
import {
  assertWithinLimits,
  renderWidget,
  vHeader,
  vHero,
  vKeyValue,
  vList,
  vNote,
  type RenderedWidget,
  type RowItem,
  type Tone,
} from "./widgetKit.ts";

/** GitHub's merge purple — one accent, used once per card. */
export const ACCENT = "#8957e5";

/** Wrap a rendered card in the block VoiceOS expects on a tool result. */
export function glance(card: RenderedWidget) {
  return { blocks: [{ type: "widget", html: card.html, height: card.height }] };
}

/**
 * First-run and revoked-connection state. This is the only "failure" that gets
 * a card instead of a thrown error, because it's the one the user can fix.
 */
export function connectCard(url: string): RenderedWidget {
  return assertWithinLimits(
    renderWidget({
      accent: ACCENT,
      label: "Connect GitHub",
      blocks: [
        vHeader({ title: "GITHUB", trailing: "Setup" }),
        vHero({
          eyebrow: "Not connected",
          title: "Connect your GitHub account",
          subtitle: "One-time approval in your browser",
        }),
        vNote(url),
      ],
    }),
  );
}

/** One pull request as the card shows it. Status text is pre-mapped by the handler. */
export interface PrRow {
  repo: string;
  number: number;
  title: string;
  url: string;
  /** e.g. "needs you", "ready", "checks failing" */
  status: string;
  tone: Tone;
}

/**
 * The my_pull_requests answer: review requests first (they block other people),
 * then the user's own PRs. vList caps at five rows, so the handler pre-trims
 * rather than letting the kit clip an arbitrary mix.
 */
export function prListCard(rows: PrRow[], openTotal: number): RenderedWidget {
  const blocks =
    rows.length === 0
      ? [
          vHeader({ title: "GITHUB", trailing: "Pull requests" }),
          vHero({
            eyebrow: "All clear",
            title: "Nothing waiting on you",
            subtitle: "No open PRs need your review",
          }),
        ]
      : [
          vHeader({ title: "GITHUB", trailing: `${openTotal} open` }),
          vList(
            rows.map(
              (pr): RowItem => ({
                title: pr.title,
                subtitle: `${pr.repo} #${pr.number}`,
                badge: { text: pr.status, tone: pr.tone },
                href: pr.url,
              }),
            ),
          ),
        ];

  return assertWithinLimits(
    renderWidget({ accent: ACCENT, label: "GitHub pull requests", blocks }),
  );
}

/** The pull_request_status answer: one PR, at depth. */
export function prStatusCard(o: {
  repo: string;
  number: number;
  title: string;
  headline: string;
  headlineTone: Tone;
  pairs: Array<{ label: string; value: string; tone?: Tone }>;
}): RenderedWidget {
  return assertWithinLimits(
    renderWidget({
      accent: ACCENT,
      label: "Pull request status",
      blocks: [
        vHeader({ title: "GITHUB", trailing: `${o.repo} #${o.number}` }),
        vHero({ eyebrow: o.headline, title: o.title }),
        vKeyValue(o.pairs),
      ],
    }),
  );
}

/** The list_notifications answer. Rows are pre-trimmed by the handler. */
export function notificationsCard(rows: RowItem[], unreadTotal: number): RenderedWidget {
  const blocks =
    rows.length === 0
      ? [
          vHeader({ title: "GITHUB", trailing: "Notifications" }),
          vHero({
            eyebrow: "Inbox zero",
            title: "No unread notifications",
            subtitle: "Nothing new since you last looked",
          }),
        ]
      : [vHeader({ title: "GITHUB", trailing: `${unreadTotal} unread` }), vList(rows)];

  return assertWithinLimits(
    renderWidget({ accent: ACCENT, label: "GitHub notifications", blocks }),
  );
}

/** The receipt for create_issue. */
export function issueCreatedCard(o: {
  repo: string;
  number: number;
  title: string;
  url: string;
}): RenderedWidget {
  return assertWithinLimits(
    renderWidget({
      accent: ACCENT,
      label: "Issue filed",
      blocks: [
        vHeader({ title: "GITHUB", trailing: "Issue filed" }),
        vHero({ eyebrow: `Issue #${o.number} · ${o.repo}`, title: o.title }),
        vNote(o.url),
      ],
    }),
  );
}

/** The receipt for merge_pull_request — one big statement of what just happened. */
export function mergedCard(o: { repo: string; pullNumber: number; method: string }): RenderedWidget {
  return assertWithinLimits(
    renderWidget({
      accent: ACCENT,
      label: "Merged",
      blocks: [
        vHeader({ title: "GITHUB", trailing: "Merged" }),
        vHero({
          eyebrow: "Merged",
          title: `Pull request #${o.pullNumber}`,
          subtitle: `${o.repo} · ${o.method}`,
        }),
      ],
    }),
  );
}
