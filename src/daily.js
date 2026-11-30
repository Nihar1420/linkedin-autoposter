import { MAX_POST_LENGTH } from "./prompts.js";
import { nextSlot } from "./schedule.js";

export const MAX_WAITING_DRAFTS = 3;
// A draft that failed because the connection dropped, for example when the Mac
// went to sleep mid-request, is tried again a little later, a few times a day.
export const MAX_DAILY_TRIES = 3;
export const RETRY_AFTER_MINUTES = 10;

/** The date and time right now on the wall clock in `timeZone`. */
export function localNow(timeZone, now = new Date()) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-CA", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    })
      .formatToParts(now)
      .map(({ type, value }) => [type, value]),
  );
  return { date: `${parts.year}-${parts.month}-${parts.day}`, time: `${parts.hour}:${parts.minute}` };
}

/** Themes that can be written now. A learning post needs something real to be about. */
export function usablePillars({ pillars, learning }) {
  return pillars.filter((pillar) => pillar.type !== "learning" || learning.trim());
}

// The angles a featured-project post takes turns between, so a run of posts
// about the same project tells its story instead of repeating itself.
export const PROJECT_ANGLES = [
  {
    name: "why it exists",
    description: "The problem this project solves, who has that problem, and why the author built it. Tell it as the project's story, using only the facts given.",
  },
  {
    name: "how it works",
    description: "Walk through how the project works, step by step, in plain language a business owner could follow. Explain one design decision and why it was made.",
  },
  {
    name: "a lesson from building it",
    description: "One specific engineering lesson or trade-off from building this project, taken from the facts given, and why it matters beyond this project.",
  },
  {
    name: "what it could do for you",
    description: "Who this project would help and what it would change for a business like theirs. If the facts say the author builds systems like this for clients, end with one low-key invitation to message the author. No hard sell.",
  },
];

export function featuredActive(featured) {
  return Boolean(featured && featured.every >= 1 && featured.name?.trim() && featured.about?.trim());
}

function projectPillar(featured, turn) {
  const angle = PROJECT_ANGLES[turn % PROJECT_ANGLES.length];
  return { name: `${featured.name.trim()}: ${angle.name}`, description: angle.description, type: "project" };
}

/** Finds the angle of a featured-project post again from its topic, for a rewrite. */
export function projectPillarFor(topic) {
  const angle = PROJECT_ANGLES.find((a) => String(topic).endsWith(`: ${a.name}`));
  return { name: topic, description: angle?.description ?? "", type: "project" };
}

/**
 * The theme for the post at position `index`. With a featured project, the
 * first post after it's set and then every `every`-th post is about the project,
 * telling its story in order, and the other themes take turns in between.
 */
export function pickPillar(settings, index) {
  const pillars = usablePillars(settings);
  const { featured } = settings;
  if (featuredActive(featured)) {
    const step = Math.max(0, index - (featured.start ?? 0));
    if (step % featured.every === 0) return projectPillar(featured, step / featured.every);
    if (!pillars.length) return projectPillar(featured, step);
    return pillars[(index - Math.ceil(step / featured.every)) % pillars.length];
  }
  if (!pillars.length) throw new Error("Add a content theme first.");
  return pillars[index % pillars.length];
}

/** Writes a draft from the account's next content theme, taking turns between themes. */
export async function draftNextPost({ store, ai }, accountId, origin = "daily") {
  const account = store.getAccount(accountId);
  const { settings, analysis } = account;
  const pillar = pickPillar(settings, account.dailyIndex);
  const { text, sources } = await ai.write({
    pillar,
    profile: analysis,
    voice: settings.voice,
    learning: settings.learning,
    featured: settings.featured,
    recentOpenings: store.recentOpenings(accountId),
  });
  store.advancePillar(accountId);
  return store.createPost({
    accountId,
    topic: pillar.name,
    body: text,
    origin,
    pillarType: pillar.type,
    sources,
  });
}

/**
 * Writes today's draft for each account that's due. Each account is marked as
 * done before the work starts, so a failure can't cause endless paid retries. A
 * dropped connection or an outage is tried again after a few minutes, up to
 * three tries a day; any other error is shown in the app instead. Drafts wait for your approval unless
 * "Post daily drafts automatically" is on, in which case each one is scheduled
 * for the next posting time.
 */
export async function runDailyDrafts(deps, now = new Date()) {
  const { store } = deps;
  for (const account of store.listAccounts()) {
    const { settings, analysis } = account;
    if (!settings.dailyDrafts || !analysis || !settings.timezone) continue;

    const { date, time } = localNow(settings.timezone, now);
    if (time < settings.draftTime) continue;
    if (account.dailyDate === date) {
      const retryDue = account.dailyRetryAt && Date.parse(account.dailyRetryAt) <= now.getTime();
      if (!retryDue) continue;
    }

    store.markDailyRun(account.id, date);
    if (store.waitingDailyDrafts(account.id) >= MAX_WAITING_DRAFTS) continue;

    try {
      const id = await draftNextPost(deps, account.id);
      if (settings.autoPostDaily) autoSchedule(store, account.id, id, now);
    } catch (err) {
      const tries = store.getAccount(account.id).dailyTries;
      if (err.retryable && tries < MAX_DAILY_TRIES) {
        store.retryDailyAt(account.id, new Date(now.getTime() + RETRY_AFTER_MINUTES * 60000).toISOString());
        store.setDailyError(account.id, `Today's draft couldn't be written yet: ${err.message} Trying again in ${RETRY_AFTER_MINUTES} minutes.`);
      } else {
        store.setDailyError(account.id, `Today's draft couldn't be written: ${err.message}`);
      }
      console.error(`Daily draft failed for ${account.name} (try ${tries}): ${err.message}`);
    }
  }
}

/**
 * Schedules a new daily draft without review. A researched post with nothing to
 * cite is still posted: the writing instructions keep it general in that case.
 */
function autoSchedule(store, accountId, postId, now) {
  const post = store.getPost(postId);
  const { settings } = store.getAccount(accountId);
  if (post.body.length > MAX_POST_LENGTH) {
    store.setDailyError(accountId, "Today's draft is over LinkedIn's length limit, so it wasn't posted automatically.");
    return;
  }
  const slot = nextSlot(settings, store.takenSlots(accountId), now.getTime());
  if (!slot) {
    store.setDailyError(accountId, "Pick at least one posting day so daily drafts can be posted automatically.");
    return;
  }
  store.schedule(postId, slot);
}

export function startDailyDrafts(deps) {
  const run = () => runDailyDrafts(deps).catch((err) => console.error("Daily draft error:", err));
  run();
  return setInterval(run, 60_000);
}
