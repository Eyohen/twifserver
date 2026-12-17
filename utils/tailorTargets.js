'use strict';

// Weekly production targets for tailors.
//
// A week runs Monday to Sunday in West Africa Time (UTC+1, which has no daylight
// saving), so "this week" is the same week for everyone in the shop whatever
// clock the server runs on.
//
// What is counted is garment pieces, not orders: an order with two garments is
// two jobs, and a tailor given 2 of a garment's 7 pieces is credited with 2.
// They count toward a tailor's week by the day Production marked the order ready.
// Nothing carries from one week to the next: each week is a count of its own
// pieces against the target in force for it.

const WAT_OFFSET_MS = 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const FINISHED_STATES = ['Ready', 'Ready for Collection', 'Completed'];

// The Monday (as YYYY-MM-DD) of the week an instant falls in.
const weekStartOf = (instant = new Date()) => {
  const shifted = new Date(new Date(instant).getTime() + WAT_OFFSET_MS);
  const sinceMonday = (shifted.getUTCDay() + 6) % 7;
  shifted.setUTCHours(0, 0, 0, 0);
  shifted.setUTCDate(shifted.getUTCDate() - sinceMonday);
  return shifted.toISOString().slice(0, 10);
};

const weekBounds = (weekStart) => {
  const [year, month, day] = weekStart.split('-').map(Number);
  const start = new Date(Date.UTC(year, month - 1, day) - WAT_OFFSET_MS);
  return { start, end: new Date(start.getTime() + 7 * DAY_MS - 1) };
};

const addWeeks = (weekStart, weeks) => {
  const [year, month, day] = weekStart.split('-').map(Number);
  return new Date(Date.UTC(year, month - 1, day + weeks * 7)).toISOString().slice(0, 10);
};

// Completed against target, never capped: 8 done on a target of 5 is 8/5.
const statusFor = (target, completed) => {
  if (target === null || target === undefined) return 'no_target';
  if (completed > target) return 'exceeded';
  if (completed === target) return 'met';
  return 'not_met';
};

// The target a week was judged against: the last one in force by the end of
// that week. A change made during the week applies to it; a change made after
// it has ended leaves it alone.
const targetForWeek = (staff, weekEnd) => {
  const history = Array.isArray(staff.weeklyTargetHistory) ? [...staff.weeklyTargetHistory] : [];
  // A target set before changes were recorded takes effect from the account's start.
  if (!history.length && staff.weeklyTarget) history.push({ target: staff.weeklyTarget, effectiveFrom: new Date(staff.createdAt || 0).toISOString() });
  const inForce = history
    .filter((entry) => entry?.effectiveFrom && new Date(entry.effectiveFrom) <= weekEnd)
    .sort((a, b) => new Date(a.effectiveFrom) - new Date(b.effectiveFrom))
    .pop();
  return inForce && Number.isFinite(Number(inForce.target)) && Number(inForce.target) > 0 ? Number(inForce.target) : null;
};

// Weeks recorded before this moment were counted one per order. Their stored
// records are left as they are, and read again by pieces whenever shown.
const PIECE_COUNT_SINCE = new Date('2026-12-19T00:00:00Z');

const asPieces = (value) => Math.max(1, Math.floor(Number(value) || 1));

// How many pieces of one garment a tailor made. Where the pieces were shared out,
// it is their own share: added up within a department, but not across them, since
// a suit's jacket and trouser work are on the same pieces. A garment that names
// tailors without shares (an older sheet) gives each of them all of its pieces.
const piecesOfItem = (item, tailorName) => {
  const shares = Array.isArray(item?.tailorAssignments) ? item.tailorAssignments : [];
  if (shares.length) {
    const byDepartment = new Map();
    shares.filter((line) => line.tailor === tailorName).forEach((line) => {
      byDepartment.set(line.department, (byDepartment.get(line.department) || 0) + asPieces(line.pieces));
    });
    return byDepartment.size ? Math.max(...byDepartment.values()) : 0;
  }
  return Array.isArray(item?.tailors) && item.tailors.includes(tailorName) ? asPieces(item.pieces) : 0;
};

const isNamed = (item) => (Array.isArray(item?.tailors) && item.tailors.length > 0)
  || (Array.isArray(item?.tailorAssignments) && item.tailorAssignments.length > 0);

// The pieces of a whole order that are a tailor's. A tailor named only on the
// sheet itself (an older one) made the garments that name nobody.
const piecesOnSheet = ({ sheetTailor, sheetTailors, sheetPieces, items }, tailorName) => {
  const list = Array.isArray(items) ? items : [];
  const named = list.reduce((sum, item) => sum + piecesOfItem(item, tailorName), 0);
  if (named) return named;
  const onSheet = sheetTailor === tailorName || (Array.isArray(sheetTailors) && sheetTailors.includes(tailorName));
  if (!onSheet) return 0;
  if (!list.length) return asPieces(sheetPieces);
  return list.filter((item) => !isNamed(item)).reduce((sum, item) => sum + asPieces(item.pieces), 0);
};

// Sheets that were finished before the finishing day was kept are given the last
// date they changed, once; from then on it does not move.
const ensureReadyDates = async (db) => {
  const { SentInvoice, sequelize } = db;
  const states = FINISHED_STATES.map((state) => `'${state}'`).join(',');
  const unstamped = await SentInvoice.findAll({
    where: {
      [db.Sequelize.Op.and]: [
        sequelize.literal(`("SentInvoice"."payload"->'orderSheet'->>'status') IN (${states})`),
        sequelize.literal(`("SentInvoice"."payload"->'orderSheet'->>'readyAt') IS NULL`),
      ],
    },
  });
  for (const row of unstamped) {
    const sheet = row.payload.orderSheet;
    const when = sheet.updatedAt || (row.updatedAt ? new Date(row.updatedAt).toISOString() : new Date().toISOString());
    await row.update({ payload: { ...row.payload, orderSheet: { ...sheet, readyAt: when } } });
  }
};

// Every finished job since a date, reduced to when it was finished, who was on it
// and how many pieces each garment had. Read with the fields picked out in the database, so the style photographs
// and receipts kept on an order are not pulled across to count it.
const finishedJobsSince = async (db, since) => {
  const [rows] = await db.sequelize.query(
    `SELECT "invoiceNumber",
            ("payload"->'orderSheet'->>'readyAt') AS "readyAt",
            ("payload"->'orderSheet'->>'tailor') AS "sheetTailor",
            ("payload"->'orderSheet'->'tailors') AS "sheetTailors",
            ("payload"->'orderSheet'->>'pieces') AS "sheetPieces",
            (SELECT COALESCE(jsonb_agg(jsonb_build_object('pieces', item->'pieces', 'tailors', item->'tailors', 'tailorAssignments', item->'tailorAssignments')), '[]'::jsonb)
               FROM jsonb_array_elements(CASE WHEN jsonb_typeof("payload"->'orderSheet'->'items') = 'array'
                                              THEN "payload"->'orderSheet'->'items' ELSE '[]'::jsonb END) AS item) AS "items"
       FROM "SentInvoices"
      WHERE ("payload"->'orderSheet'->>'status') IN (:states)
        AND ("payload"->>'archivedAt') IS NULL
        AND ("payload"->'orderSheet'->>'archivedAt') IS NULL
        AND ("payload"->'orderSheet'->>'readyAt')::timestamptz >= :since`,
    { replacements: { states: FINISHED_STATES, since } }
  );
  return rows.map((row) => ({ ...row, readyAt: new Date(row.readyAt) }));
};

// The jobs behind one tailor's count for a week: every job finished in it that
// the tailor was on, with what was recorded against each. This reads the same
// rule `completedIn` counts by, so the list always adds up to the figure. The
// style photographs and videos are left out in the database, not pulled across.
const jobsCompletedBy = async (db, tailorName, bounds) => {
  const [rows] = await db.sequelize.query(
    `SELECT "invoiceNumber", "customerName", "store",
            (("payload"->'orderSheet') - 'items' - 'styleImages' - 'styleVideos') AS "sheet",
            (SELECT COALESCE(jsonb_agg(item - 'styleImages' - 'styleVideos'), '[]'::jsonb)
               FROM jsonb_array_elements(CASE WHEN jsonb_typeof("payload"->'orderSheet'->'items') = 'array'
                                              THEN "payload"->'orderSheet'->'items' ELSE '[]'::jsonb END) AS item) AS "items"
       FROM "SentInvoices"
      WHERE ("payload"->'orderSheet'->>'status') IN (:states)
        AND ("payload"->>'archivedAt') IS NULL
        AND ("payload"->'orderSheet'->>'archivedAt') IS NULL
        AND ("payload"->'orderSheet'->>'readyAt')::timestamptz BETWEEN :start AND :end
      ORDER BY ("payload"->'orderSheet'->>'readyAt')::timestamptz DESC`,
    { replacements: { states: FINISHED_STATES, start: bounds.start, end: bounds.end } }
  );
  return rows
    .map((row) => {
      const sheet = row.sheet || {};
      return { ...row, pieces: piecesOnSheet({ sheetTailor: sheet.tailor, sheetTailors: sheet.tailors, sheetPieces: sheet.pieces, items: row.items }, tailorName) };
    })
    .filter((row) => row.pieces > 0);
};

const completedIn = (jobs, tailorName, bounds) => jobs
  .filter((job) => job.readyAt >= bounds.start && job.readyAt <= bounds.end)
  .reduce((sum, job) => sum + piecesOnSheet(job, tailorName), 0);

// What one tailor's week came to. A week that has ended is read from the stored
// record if there is one, and written once if not; the current week is always
// worked out afresh, since it is still going.
const weekFigures = async (db, staff, weekStart, jobs, now = new Date(), stored = null) => {
  const bounds = weekBounds(weekStart);
  const closed = bounds.end < now;
  if (closed && stored && !(new Date(stored.createdAt) < PIECE_COUNT_SINCE)) {
    return { weekStart, weekEnd: bounds.end.toISOString(), target: stored.target, completed: stored.completed, status: stored.status, closed: true };
  }
  // A week recorded under the old count keeps the target it was judged on.
  const target = closed && stored ? stored.target : targetForWeek(staff, bounds.end);
  const completed = completedIn(jobs, staff.displayName, bounds);
  const status = statusFor(target, completed);
  if (closed && !stored) {
    // Written once and never updated: the week has ended.
    await db.TailorWeeklyRecord.findOrCreate({
      where: { staffId: staff.id, weekStart },
      defaults: { target, completed, status },
    });
  }
  return { weekStart, weekEnd: bounds.end.toISOString(), target, completed, status, closed };
};

// Results worth a manager's eye. They are only ever shown, never acted on: any
// bonus or deduction is for management to decide.
const reviewFlag = (closedWeeks) => {
  const recent = closedWeeks.filter((week) => week.target !== null);
  if (recent[0]?.status === 'exceeded') {
    return { type: 'bonus_review', text: 'Exceeded the target last week. Management may wish to consider a bonus.' };
  }
  const streak = [];
  for (const week of recent) {
    if (week.status !== 'not_met') break;
    streak.push(week);
  }
  if (streak.length >= 3) {
    return { type: 'performance_review', text: `Target not met ${streak.length} weeks running. Management may wish to review.` };
  }
  return null;
};

module.exports = {
  FINISHED_STATES,
  weekStartOf,
  weekBounds,
  addWeeks,
  statusFor,
  targetForWeek,
  ensureReadyDates,
  finishedJobsSince,
  jobsCompletedBy,
  completedIn,
  piecesOfItem,
  weekFigures,
  reviewFlag,
};
