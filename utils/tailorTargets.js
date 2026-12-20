'use strict';

// Weekly production targets for tailors.
//
// A week runs Monday to Sunday in West Africa Time (UTC+1, which has no daylight
// saving), so "this week" is the same week for everyone in the shop whatever
// clock the server runs on.
//
// What is counted is garment pieces, not orders: an order with two garments is
// two jobs, and a tailor given 2 of a garment's 7 pieces is credited with 2.
// A piece counts for a tailor only when that tailor marks their own work ready;
// the Production Manager confirming the order does not add to anyone's target.
// It belongs to the week in which Production, the Owner or an Admin gave that tailor
// the pieces, however late it is finished: the day they were handed over is the only
// thing that picks the week. The order's own date and the due date play no part in it.
// The due date and the day the tailor marked the work ready decide On Time or Delayed.
// Pieces handed to the same tailor on different days are counted in the week of each.
// Work from before the handover day was kept is placed as it was before (by its due day,
// or the day it was finished) until its day can be recovered from the notice the tailor
// was sent. Nothing carries from one week to the next: each week is a count of its own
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

// Jobs finished before tailors' own finishing was the only thing counted were
// dated by Production's confirmation, and stay as they were.
const READY_RULE_SINCE = new Date('2026-12-19T00:00:00Z');

const departmentsOfStaff = (staff) => [...new Set([
  ...(Array.isArray(staff?.tailorDepartments) ? staff.tailorDepartments : []),
  staff?.tailorDepartment,
].filter(Boolean))];

const asTailor = (tailor, staff) => (typeof tailor === 'string'
  ? { name: tailor, departments: departmentsOfStaff(staff) }
  : { name: tailor.name || tailor.displayName, departments: tailor.departments || departmentsOfStaff(tailor) });

// The Lagos day (YYYY-MM-DD) an instant falls on.
const lagosDay = (instant) => new Date(new Date(instant).getTime() + WAT_OFFSET_MS).toISOString().slice(0, 10);
const latest = (list) => list.filter(Boolean).sort().pop() || '';
const earliest = (list) => list.filter(Boolean).sort()[0] || '';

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

// What one tailor made on one order, line by line: the pieces, the date they were
// given to finish them, and when they marked them ready. Only work they have
// marked ready appears, except on an order finished before that was the rule.
const linesOfJob = (job, tailor) => {
  const { name, departments: mine } = asTailor(tailor);
  const items = Array.isArray(job.items) ? job.items : [];
  const legacyAt = FINISHED_STATES.includes(job.status) && job.readyAt && new Date(job.readyAt) < READY_RULE_SINCE
    ? new Date(job.readyAt).toISOString() : '';
  const lines = [];
  const add = (pieces, dueDate, readyAt, item, allocatedAt = '') => {
    const at = readyAt || legacyAt;
    if (pieces > 0 && at) lines.push({ pieces, dueDate: dueDate || '', readyAt: at, allocatedAt: allocatedAt || '', item });
  };
  for (const item of items) {
    const shares = Array.isArray(item?.tailorAssignments) ? item.tailorAssignments : [];
    const itemDepartments = Array.isArray(item?.departments) ? item.departments : [];
    if (shares.length) {
      const own = shares.filter((line) => line.tailor === name);
      if (!own.length) continue;
      const finished = item.tailorReadyAt?.[name]
        || latest(own.filter((line) => item.departmentReady?.[line.department]).map((line) => item.departmentReadyAt?.[line.department]));
      const total = piecesOfItem(item, name);
      const due = earliest(own.map((line) => line.dueDate));
      // The batches handed over, from the department they have most pieces in (a suit's
      // jacket and trouser work are on the same pieces, so one department's batches are the pieces').
      const main = own.reduce((best, line) => (asPieces(line.pieces) > asPieces(best.pieces) ? line : best), own[0]);
      let batches = Array.isArray(main.allocations) && main.allocations.length
        ? main.allocations.map((batch) => ({ at: batch.at || '', pieces: Number(batch.pieces) || 0 })).filter((batch) => batch.pieces > 0)
        : [{ at: main.assignedAt || '', pieces: total }];
      const given = batches.reduce((sum, batch) => sum + batch.pieces, 0);
      // Should the batches not add up to the pieces, the last one takes the difference.
      if (given !== total) {
        const others = batches.slice(0, -1).reduce((sum, batch) => sum + batch.pieces, 0);
        batches = total - others > 0 ? [...batches.slice(0, -1), { ...batches[batches.length - 1], pieces: total - others }] : [{ at: batches[0]?.at || '', pieces: total }];
      }
      batches.forEach((batch) => add(batch.pieces, due, finished, item, batch.at));
      continue;
    }
    if (!(Array.isArray(item?.tailors) && item.tailors.includes(name))) continue;
    const theirs = itemDepartments.filter((department) => mine.includes(department));
    const done = theirs.length && theirs.every((department) => item.departmentReady?.[department]);
    add(asPieces(item.pieces),
      earliest(theirs.map((department) => item.tailorDueDates?.[department] || item.tailorDueDate)) || item.tailorDueDate || '',
      done ? latest(theirs.map((department) => item.departmentReadyAt?.[department])) : '', item,
      item.tailorAssignedAt?.[name] || '');
  }
  // An older sheet that names its tailor only as a whole.
  const onSheet = job.sheetTailor === name || (Array.isArray(job.sheetTailors) && job.sheetTailors.includes(name));
  if (onSheet) {
    const unnamed = items.filter((item) => !isNamed(item));
    const garments = items.length ? unnamed : [{ pieces: job.sheetPieces }];
    garments.forEach((item) => add(asPieces(item.pieces), job.sheetDue || '', '', item));
  }
  return lines;
};

// The moment a line belongs to: the day it was allocated to the tailor. Where that was
// never recorded (work from before it was kept and with no assignment notice to read it
// from), it is placed as it used to be: its due day, or the day it was finished where no
// date was given; work finished before its due week counts in the week it was finished,
// since a week still to come has no figure to add it to.
const anchorOf = (line) => {
  // The day the pieces were handed to the tailor, wherever that is known.
  if (line.allocatedAt) return new Date(line.allocatedAt);
  const finished = new Date(line.readyAt);
  if (!line.dueDate) return finished;
  const due = new Date(`${line.dueDate}T12:00:00+01:00`);
  return finished < due ? finished : due;
};

// On Time when the work was marked ready on or before the day the tailor was given to finish
// it, Delayed when after it; blank when there was no such day. Lagos days.
const timingOf = (dueDate, readyAt) => {
  if (!dueDate || !readyAt) return '';
  return lagosDay(readyAt) <= String(dueDate).slice(0, 10) ? 'On Time' : 'Delayed';
};

const piecesOnSheet = (job, tailor) => linesOfJob(job, tailor).reduce((sum, line) => sum + line.pieces, 0);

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

// Work given to tailors before the handover day was kept has no day recorded against it.
// The tailor was told when they were first given an order, so that notice is read once to
// give each such tailor's pieces their day. Anything with no notice is left as it was and
// placed by the earlier rule. Each sheet is looked at once.
const ensureAllocationDates = async (db) => {
  const { sequelize, OmsNotification } = db;
  const [rows] = await sequelize.query(
    `SELECT "invoiceNumber",
            (SELECT COALESCE(jsonb_agg(jsonb_build_object('tailors', item->'tailors', 'tailorAssignments', item->'tailorAssignments', 'tailorAssignedAt', item->'tailorAssignedAt') ORDER BY position), '[]'::jsonb)
               FROM jsonb_array_elements(CASE WHEN jsonb_typeof("payload"->'orderSheet'->'items') = 'array'
                                              THEN "payload"->'orderSheet'->'items' ELSE '[]'::jsonb END) WITH ORDINALITY AS entry(item, position)) AS "items"
       FROM "SentInvoices"
      WHERE ("payload"->'orderSheet'->>'status') IN ('Assigned', 'In Progress', 'Ready', 'Ready for Collection', 'Completed')
        AND ("payload"->'orderSheet'->>'allocationsStamped') IS NULL`
  );
  if (!rows.length) return;
  const notices = await OmsNotification.findAll({
    where: sequelize.literal(`"metadata"->>'event' = 'tailor_assigned'`),
    attributes: ['createdAt', 'metadata'],
    raw: true,
  });
  const firstTold = new Map();
  for (const notice of notices) {
    const key = `${notice.metadata?.invoiceNumber}|${notice.metadata?.tailorName}`;
    const at = new Date(notice.createdAt).toISOString();
    if (!firstTold.has(key) || at < firstTold.get(key)) firstTold.set(key, at);
  }
  for (const row of rows) {
    const changes = [];
    (Array.isArray(row.items) ? row.items : []).forEach((item, index) => {
      if (Array.isArray(item.tailorAssignments) && item.tailorAssignments.length) {
        let touched = false;
        const stamped = item.tailorAssignments.map((line) => {
          if ((Array.isArray(line.allocations) && line.allocations.length) || line.assignedAt) return line;
          const at = firstTold.get(`${row.invoiceNumber}|${line.tailor}`);
          if (!at) return line;
          touched = true;
          return { ...line, assignedAt: at, allocations: [{ at, pieces: asPieces(line.pieces) }] };
        });
        if (touched) changes.push({ path: `{orderSheet,items,${index},tailorAssignments}`, value: stamped });
      } else if (Array.isArray(item.tailors) && item.tailors.length) {
        const known = item.tailorAssignedAt || {};
        const added = Object.fromEntries(item.tailors.filter((name) => !known[name] && firstTold.get(`${row.invoiceNumber}|${name}`)).map((name) => [name, firstTold.get(`${row.invoiceNumber}|${name}`)]));
        if (Object.keys(added).length) changes.push({ path: `{orderSheet,items,${index},tailorAssignedAt}`, value: { ...known, ...added } });
      }
    });
    for (const change of changes) {
      await sequelize.query(
        `UPDATE "SentInvoices" SET "payload" = jsonb_set("payload", :path::text[], :value::jsonb) WHERE "invoiceNumber" = :invoiceNumber`,
        { replacements: { path: change.path, value: JSON.stringify(change.value), invoiceNumber: row.invoiceNumber } }
      );
    }
    await sequelize.query(
      `UPDATE "SentInvoices" SET "payload" = jsonb_set("payload", '{orderSheet,allocationsStamped}', 'true'::jsonb) WHERE "invoiceNumber" = :invoiceNumber`,
      { replacements: { invoiceNumber: row.invoiceNumber } }
    );
  }
};

// Every finished job since a date, reduced to when it was finished, who was on it
// and how many pieces each garment had. Read with the fields picked out in the database, so the style photographs
// and receipts kept on an order are not pulled across to count it.
const finishedJobsSince = async (db) => {
  const [rows] = await db.sequelize.query(
    `SELECT "invoiceNumber",
            ("payload"->'orderSheet'->>'status') AS "status",
            ("payload"->'orderSheet'->>'readyAt') AS "readyAt",
            ("payload"->'orderSheet'->>'tailor') AS "sheetTailor",
            ("payload"->'orderSheet'->'tailors') AS "sheetTailors",
            ("payload"->'orderSheet'->>'pieces') AS "sheetPieces",
            ("payload"->'orderSheet'->>'tailorDueDate') AS "sheetDue",
            (SELECT COALESCE(jsonb_agg(jsonb_build_object('pieces', item->'pieces', 'tailors', item->'tailors', 'tailorAssignments', item->'tailorAssignments',
                    'departments', item->'departments', 'departmentReady', item->'departmentReady', 'departmentReadyAt', item->'departmentReadyAt',
                    'tailorReadyAt', item->'tailorReadyAt', 'tailorDueDates', item->'tailorDueDates', 'tailorDueDate', item->'tailorDueDate', 'tailorAssignedAt', item->'tailorAssignedAt')), '[]'::jsonb)
               FROM jsonb_array_elements(CASE WHEN jsonb_typeof("payload"->'orderSheet'->'items') = 'array'
                                              THEN "payload"->'orderSheet'->'items' ELSE '[]'::jsonb END) AS item) AS "items"
       FROM "SentInvoices"
      WHERE ("payload"->'orderSheet'->>'status') IN ('Assigned', 'In Progress', 'Ready', 'Ready for Collection', 'Completed')
        AND ("payload"->>'archivedAt') IS NULL
        AND ("payload"->'orderSheet'->>'archivedAt') IS NULL`
  );
  return rows;
};

// The jobs behind one tailor's count for a week: every job they have finished
// work on that belongs to it, with what was recorded against each. This reads the
// same rule `completedIn` counts by, so the list always adds up to the figure.
// The style photographs and videos are left out in the database.
const jobsCompletedBy = async (db, tailor, bounds) => {
  const [rows] = await db.sequelize.query(
    `SELECT "invoiceNumber", "customerName", "store",
            (("payload"->'orderSheet') - 'items' - 'styleImages' - 'styleVideos') AS "sheet",
            (SELECT COALESCE(jsonb_agg(item - 'styleImages' - 'styleVideos'), '[]'::jsonb)
               FROM jsonb_array_elements(CASE WHEN jsonb_typeof("payload"->'orderSheet'->'items') = 'array'
                                              THEN "payload"->'orderSheet'->'items' ELSE '[]'::jsonb END) AS item) AS "items"
       FROM "SentInvoices"
      WHERE ("payload"->'orderSheet'->>'status') IN ('Assigned', 'In Progress', 'Ready', 'Ready for Collection', 'Completed')
        AND ("payload"->>'archivedAt') IS NULL
        AND ("payload"->'orderSheet'->>'archivedAt') IS NULL`
  );
  return rows
    .map((row) => {
      const sheet = row.sheet || {};
      const lines = linesOfJob({
        status: sheet.status, readyAt: sheet.readyAt, sheetTailor: sheet.tailor, sheetTailors: sheet.tailors, sheetPieces: sheet.pieces, sheetDue: sheet.tailorDueDate, items: row.items,
      }, tailor).filter((line) => anchorOf(line) >= bounds.start && anchorOf(line) <= bounds.end);
      return { ...row, lines, pieces: lines.reduce((sum, line) => sum + line.pieces, 0), finishedAt: latest(lines.map((line) => line.readyAt)) };
    })
    .filter((row) => row.pieces > 0)
    .sort((a, b) => new Date(b.finishedAt) - new Date(a.finishedAt));
};

// Each week of a tailor's history reads the same jobs, so a job's lines for a
// tailor are worked out once.
const lineCache = new WeakMap();
const linesFor = (job, tailor) => {
  const { name } = asTailor(tailor);
  const known = lineCache.get(job) || new Map();
  if (!known.has(name)) known.set(name, linesOfJob(job, tailor));
  lineCache.set(job, known);
  return known.get(name);
};

const completedIn = (jobs, tailor, bounds) => jobs
  .reduce((sum, job) => sum + linesFor(job, tailor)
    .filter((line) => anchorOf(line) >= bounds.start && anchorOf(line) <= bounds.end)
    .reduce((inner, line) => inner + line.pieces, 0), 0);

// What one tailor's week came to. A week that has ended is read from the stored
// record if there is one, and written once if not; the current week is always
// worked out afresh, since it is still going.
const weekFigures = async (db, staff, weekStart, jobs, now = new Date(), stored = null) => {
  const bounds = weekBounds(weekStart);
  const closed = bounds.end < now;
  // A week that has ended keeps the target it was judged on. Its count is read
  // again each time, because a job that belongs to it can still be finished late.
  const target = closed && stored ? stored.target : targetForWeek(staff, bounds.end);
  const completed = completedIn(jobs, asTailor(staff.displayName, staff), bounds);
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
  ensureAllocationDates,
  finishedJobsSince,
  jobsCompletedBy,
  completedIn,
  piecesOfItem,
  linesOfJob,
  lagosDay,
  timingOf,
  latestOf: latest,
  asTailor,
  weekFigures,
  reviewFlag,
};
