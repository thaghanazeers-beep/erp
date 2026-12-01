/**
 * Automatic Notion → Mayvel sync: runs at the top of every hour (00:00, 01:00,
 * … 08:00 …) in NOTION_SYNC_TZ, so the 8 AM morning sync is one of them.
 *
 * Env:
 *   NOTION_AUTO_SYNC=false   turn the scheduler off
 *   NOTION_SYNC_TZ           IANA time zone for the schedule (default Asia/Kolkata)
 *   NOTION_SYNC_HOURS        optional comma list of hours to run at, e.g. "8,12,16"
 *                            (default: every hour)
 *
 * A tick is skipped when a sync (manual or automatic) is already running, so
 * runs never overlap. Each hour slot runs at most once per process.
 */
const mongoose = require('mongoose');
const notionSync = require('./notionSync');

const TICK_MS = 30 * 1000;
const WINDOW_MIN = 10; // start within the first 10 minutes of the hour (covers restarts/sleep)

function nowParts(tz) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-GB', {
    timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(new Date()).map(p => [p.type, p.value]));
  return { day: `${parts.year}-${parts.month}-${parts.day}`, hour: Number(parts.hour), minute: Number(parts.minute) };
}

function start() {
  if (process.env.NOTION_AUTO_SYNC === 'false') { console.log('[notion-auto-sync] disabled (NOTION_AUTO_SYNC=false)'); return; }
  if (!notionSync.status().configured) { console.log('[notion-auto-sync] off — NOTION_TOKEN / NOTION_TASKS_DB not set'); return; }

  const tz = process.env.NOTION_SYNC_TZ || 'Asia/Kolkata';
  const hours = (process.env.NOTION_SYNC_HOURS || '').split(',').map(h => h.trim()).filter(Boolean).map(Number);
  const runsAt = (h) => !hours.length || hours.includes(h);
  let lastSlot = null;

  const tick = () => {
    const { day, hour, minute } = nowParts(tz);
    const slot = `${day} ${hour}`;
    if (slot === lastSlot || minute >= WINDOW_MIN || !runsAt(hour)) return;
    if (mongoose.connection.readyState !== 1) return;          // retry next tick
    if (notionSync.status().running) { lastSlot = slot; return; } // someone is already syncing
    lastSlot = slot;
    console.log(`[notion-auto-sync] starting ${slot}:00 (${tz})`);
    notionSync.runNotionSync({ startedBy: 'Auto-sync', log: (m) => console.log(`[notion-sync] ${m}`) })
      .then(r => console.log(`[notion-auto-sync] done in ${Math.round(r.durationMs / 1000)}s: ${JSON.stringify(r)}`))
      .catch(e => console.error('[notion-auto-sync] failed:', e.message));
  };

  setInterval(tick, TICK_MS).unref?.();
  console.log(`[notion-auto-sync] on — ${hours.length ? `at ${hours.join(', ')}:00` : 'every hour'} (${tz})`);
}

module.exports = { start };
