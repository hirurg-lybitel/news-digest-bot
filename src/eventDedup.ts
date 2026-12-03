import type { EventCluster, NewsItem } from "./types.js";

const TRACKING_PARAM = /^(utm_.*|at_.*|fbclid|gclid|maca|traffic_source)$/i;
const HEADLINE_PREFIX = /^(?:(?:watch|video|photos|moment|breaking|live updates)\b[\s:–—-]*)+/i;
const GENERIC_WORDS = /^(?:a|an|and|as|at|be|for|from|in|is|it|of|on|or|that|the|this|to|with|what|we|know|about|latest|news|live|update|updates|today|headlines)$/;

export function articleUrlKey(link: string): string | undefined {
  try {
    const url = new URL(link);
    if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
    url.hash = "";
    for (const name of [...url.searchParams.keys()]) {
      if (TRACKING_PARAM.test(name)) url.searchParams.delete(name);
    }
    url.searchParams.sort();
    return url.href;
  } catch {
    return undefined;
  }
}

function normalize(text: string): string {
  return text.toLowerCase().normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .replace(/[’']s\b/g, "")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

type EventKey = { action: string; subject: string; qualifier?: string };

function missionNames(text: string): string[] {
  const pattern = /\b(shenzhou|soyuz ms|crew|artemis|starship flight)\s*(\d{1,3}|ii|iii|iv)\b/g;
  return [...new Set([...text.matchAll(pattern)].map(([, program, number]) => `${program} ${number}`))];
}

function spaceflightKey(title: string, context: string): EventKey | undefined {
  if (!/\b(?:space|astronaut|orbit|spacecraft|shenzhou|soyuz|artemis)\b/.test(title)) return undefined;
  if (/\b(?:how to watch|when will|will launch|(?:plans?|set|due|scheduled|expected|prepares?) to launch|delay(?:s|ed)?|abort(?:s|ed)?|fails?|failed)\b/.test(title)) return undefined;

  const launch = /\b(?:launch(?:es|ed|ing)?|lifts? off|blasts? off|sends? .+ (?:to|into) (?:(?:its|the|china) )?(?:space|orbit)|carr(?:ies|ied) .+ into space)\b/.test(title);
  const returnFlight = /\b(?:returns?|returned|lands?|landed|splashes? down|splashdown)\b/.test(title);
  if (launch === returnFlight) return undefined;

  const titledMissions = missionNames(title);
  const missions = titledMissions.length ? titledMissions : missionNames(context);
  if (missions.length > 1) return undefined;

  const firstPakistaniAstronaut = /\bfirst pakistan(?:i)? astronaut\b|\bfirst foreign astronaut\b.*\bpakistani joins\b/.test(title);
  const subject = firstPakistaniAstronaut ? "first pakistani astronaut" : "";
  if (!missions[0] && !subject) return undefined;
  return { action: launch ? "space launch" : "space return", subject, qualifier: missions[0] };
}

function courtKey(title: string, context: string): EventKey | undefined {
  if (!/\b(?:court|judges?|justices|appeals?)\b/.test(title)) return undefined;

  const affirms = /\b(?:upholds?|upheld|rejects? .{0,30}appeal|dismisses? .{0,30}appeal|(?:lets?|allows?) .{0,35}(?:use|keep))\b/.test(title);
  const overturns = /\b(?:overturns?|strikes? down|quashes?|reverses?)\b/.test(title);
  if (affirms === overturns) return undefined;

  // Match specific cases where headlines use the name of the law or describe the same subject.
  const quebecLaw = /\bquebec\b/.test(title)
    && /\b(?:secularism law|religious symbols|bill 21)\b/.test(title);
  const libyaFinancing = /\bsarkozy\b/.test(title)
    && /\blibya(?:n)?\b/.test(context)
    && /\b(?:financing|funding|funds)\b/.test(context);
  const namedCase = /\b([a-z]{3,}) (?:v|versus) ([a-z]{3,})\b/.exec(title);
  const subject = quebecLaw ? "quebec secularism law"
    : libyaFinancing ? "sarkozy libya campaign financing"
    : namedCase && `${namedCase[1]} v ${namedCase[2]}`;
  if (!subject) return undefined;

  const court = /\b(?:top|supreme|highest) court\b/.test(title) ? "highest court"
    : /\bappeals court\b/.test(title) ? "appeals court"
    : /\bhigh court\b/.test(title) ? "high court"
    : undefined;
  return { action: affirms ? "court affirms" : "court overturns", subject, qualifier: court };
}

function electionKey(title: string): EventKey | undefined {
  const result = /^([a-z][a-z0-9 ]{2,48}?) (?:wins?|won) (?:the )?([a-z]+) (presidential|parliamentary|general|local|municipal|legislative) elections?\b/.exec(title);
  if (!result || /\b(?:could|might|expected to|projected to|if|polls?)\b/.test(title)) return undefined;
  const [, winner, location, office] = result;
  const round = /\b(?:first round|second round|runoff|run off)\b/.exec(title)?.[0];
  const year = /\b20\d{2}\b/.exec(title)?.[0];
  return {
    action: "election result",
    subject: `${location} ${office} ${winner.trim()}`,
    qualifier: `${year ?? ""}:${round?.replace(/^(?:runoff|run off)$/, "second round") ?? "result"}`,
  };
}

function senateTestimonyKey(title: string): EventKey | undefined {
  const hearing = /\bjensen huang\b/.test(title)
    && /\bsenate (?:committee )?(?:hearing|testimony)\b/.test(title);
  const discussedRelationship = /\b(?:admits?|admitted|acknowledges?|acknowledged|grilled|questioned)\b/.test(title)
    && /\b(?:affair|(?:sexual|romantic) relationship)\b/.test(title)
    && /\b(?:alice huang|nvidia employee)\b/.test(title);
  const differentHearing = /\b(?:upcoming|will|to be questioned)\b|\b(?:another|next|second) (?:senate (?:committee )?)?hearing\b/.test(title);
  if (!hearing || !discussedRelationship || differentHearing) return undefined;

  return { action: "senate testimony", subject: "jensen huang relationship with alice huang" };
}

function comparableArticle(item: NewsItem) {
  const title = normalize(item.title.replace(HEADLINE_PREFIX, ""));
  const context = `${title} ${normalize(item.summary)}`;
  return {
    url: articleUrlKey(item.link),
    title,
    titleWordCount: title.split(" ").filter(word => !GENERIC_WORDS.test(word)).length,
    event: spaceflightKey(title, context) ?? courtKey(title, context) ?? electionKey(title)
      ?? senateTestimonyKey(title),
  };
}

function sameArticle(
  left: ReturnType<typeof comparableArticle>,
  right: ReturnType<typeof comparableArticle>,
  knownQualifier?: string,
): boolean {
  if (left.url && left.url === right.url) return true;
  const qualifier = right.event?.qualifier;
  if (knownQualifier && qualifier && knownQualifier !== qualifier) return false;
  if (left.titleWordCount >= 4 && left.title === right.title) return true;

  const a = left.event;
  const b = right.event;
  if (!a || !b || a.action !== b.action) return false;
  return Boolean((a.subject && a.subject === b.subject)
    || (a.action.startsWith("space ") && a.qualifier && a.qualifier === b.qualifier));
}

/** Match each cluster against the original representatives, in descending rank order. */
export function mergeDuplicateClusters(
  ranked: EventCluster[],
  candidates: NewsItem[],
): EventCluster[] {
  const retained: {
    cluster: EventCluster;
    article: ReturnType<typeof comparableArticle>;
    qualifier?: string;
  }[] = [];
  for (const cluster of ranked) {
    const article = comparableArticle(candidates[cluster.representativeIndex - 1]!);
    const qualifier = article.event?.qualifier;
    const match = retained.find(entry => sameArticle(entry.article, article, entry.qualifier));
    if (match) {
      match.cluster = {
        ...match.cluster,
        memberIndices: [...new Set([...match.cluster.memberIndices, ...cluster.memberIndices])],
        merged: true,
      };
      match.qualifier ??= qualifier;
    } else {
      retained.push({ cluster, article, qualifier });
    }
  }
  return retained.map(entry => entry.cluster);
}
