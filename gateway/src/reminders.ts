// The user's reminders: kept here (not in the agent container) so every device can read and tick
// them off while the agent is away or asleep. The agent reads and writes the same list through
// the agent entry (circle-plugins' @circle/dsh-reminders).
//
// A reminder with a time (`dueAt`) fires when it comes: `onDue` gets it (the conversation records a
// `reminder_due` event and asks the agent to tell the user). Ones that came due while the gateway
// was down fire on start if they are recent; older ones are marked as fired quietly.
//
// Scheduled tasks are reminders with a `task`: when one fires the agent runs the task in the
// background and reports. A one-off task is completed when it fires (the agent did it, not the
// user); a reminder with `repeat` moves on to its next time instead, so it fires again.
import { randomUUID } from 'node:crypto'
import type { Reminder, ReminderInput, ReminderRepeat } from '@circle/protocol'
import type { Store } from './store.js'

export interface RemindersOptions {
  store: Store
  /** A reminder was added, changed (including fired) or removed (`deleted`). */
  onChange: (reminder: Reminder, deleted?: boolean) => void
  /** A timed reminder came due, or (`manual`) the user started a scheduled task by hand. */
  onDue: (reminder: Reminder, manual?: boolean) => void
  log?: (line: string) => void
  now?: () => number
}

/** Missed while the gateway was down for longer than this: no late announcement. */
export const LATE_GRACE_MS = 12 * 60 * 60_000
/** setTimeout cannot wait longer than ~24.8 days; wake up at least this often and look again. */
const MAX_SLEEP_MS = 6 * 60 * 60_000
/** Completed reminders GET /v1/reminders returns. */
const COMPLETED_LIMIT = 200

export class ReminderNotFound extends Error {}
/** The request does not make a valid reminder (e.g. a repeat without a time). */
export class ReminderInvalid extends Error {}

export class Reminders {
  private readonly store: Store
  private readonly now: () => number
  private readonly log: (line: string) => void
  private timer: NodeJS.Timeout | undefined
  private running = false

  constructor(private readonly options: RemindersOptions) {
    this.store = options.store
    this.now = options.now ?? Date.now
    this.log = options.log ?? (() => {})
  }

  /** Starts firing due reminders. */
  start(): void {
    this.running = true
    this.check()
  }

  stop(): void {
    this.running = false
    clearTimeout(this.timer)
    this.timer = undefined
  }

  list(): Reminder[] {
    return this.store.listReminders(COMPLETED_LIMIT)
  }

  get(id: string): Reminder | undefined {
    return this.store.getReminder(id)
  }

  create(input: ReminderInput, createdBy: Reminder['createdBy']): Reminder {
    const now = this.now()
    const reminder: Reminder = {
      id: `rem_${randomUUID().replaceAll('-', '').slice(0, 16)}`,
      title: input.title!,
      ...(input.notes ? { notes: input.notes } : {}),
      ...(input.dueDate ? { dueDate: input.dueDate } : {}),
      ...(input.dueAt ? { dueAt: input.dueAt } : {}),
      completed: input.completed === true,
      ...(input.completed === true ? { completedAt: now } : {}),
      createdAt: now,
      updatedAt: now,
      createdBy,
      ...(input.task ? { task: input.task } : {}),
      ...(input.repeat ? { repeat: input.repeat } : {}),
    }
    checkRepeat(reminder)
    this.store.putReminder(reminder)
    this.options.onChange(reminder)
    this.check()
    return reminder
  }

  update(id: string, patch: ReminderInput): Reminder {
    const current = this.store.getReminder(id)
    if (!current) throw new ReminderNotFound(`reminder ${id} does not exist`)
    const now = this.now()
    const next: Reminder = { ...current, updatedAt: now }
    if (patch.title !== undefined) next.title = patch.title
    if (patch.notes !== undefined) setOptional(next, 'notes', patch.notes ?? undefined)
    if (patch.dueDate !== undefined) {
      setOptional(next, 'dueDate', patch.dueDate ?? undefined)
      if (patch.dueDate !== null) delete next.dueAt
    }
    if (patch.dueAt !== undefined) {
      setOptional(next, 'dueAt', patch.dueAt ?? undefined)
      if (patch.dueAt !== null) delete next.dueDate
    }
    // A new time is a new appointment: tell the agent again when it comes.
    if (next.dueAt !== current.dueAt) delete next.firedAt
    if (patch.completed !== undefined && patch.completed !== current.completed) {
      next.completed = patch.completed
      setOptional(next, 'completedAt', patch.completed ? now : undefined)
    }
    if (patch.task !== undefined) setOptional(next, 'task', patch.task ?? undefined)
    if (patch.repeat !== undefined) setOptional(next, 'repeat', patch.repeat ?? undefined)
    // A day instead of a time cannot repeat: the repeat goes with the time.
    if (patch.dueDate && patch.repeat === undefined) delete next.repeat
    checkRepeat(next)
    this.store.putReminder(next)
    this.options.onChange(next)
    this.check()
    return next
  }

  /**
   * Runs a scheduled task now (the client's 立即开始), whatever its time. A one-off task is then
   * completed; a repeating one keeps its schedule.
   */
  run(id: string): Reminder {
    const current = this.store.getReminder(id)
    if (!current) throw new ReminderNotFound(`reminder ${id} does not exist`)
    if (!current.task) throw new ReminderInvalid('this reminder has no task to run')
    const now = this.now()
    const next: Reminder = { ...current, updatedAt: now }
    if (!current.repeat && !current.completed) {
      next.completed = true
      next.completedAt = now
    }
    this.store.putReminder(next)
    this.options.onChange(next)
    this.log(`task ${id} started by hand`)
    this.options.onDue({ ...current, firedAt: now }, true)
    this.check()
    return next
  }

  remove(id: string): void {
    const current = this.store.getReminder(id)
    if (!current || !this.store.deleteReminder(id)) throw new ReminderNotFound(`reminder ${id} does not exist`)
    this.options.onChange(current, true)
    this.check()
  }

  /** Fires what is due and sleeps until the next one. */
  private check(): void {
    if (!this.running) return
    clearTimeout(this.timer)
    const now = this.now()
    for (const reminder of this.store.unfiredReminders(now)) {
      const late = now - reminder.dueAt! > LATE_GRACE_MS
      const fired: Reminder = { ...reminder, firedAt: now }
      // What stays stored: a repeating reminder waits for its next time; a one-off task that ran is done.
      const after: Reminder = { ...fired }
      if (reminder.repeat) after.dueAt = nextOccurrence(reminder.dueAt!, reminder.repeat, now)
      else if (reminder.task && !late) {
        after.completed = true
        after.completedAt = now
      }
      this.store.putReminder(after)
      this.options.onChange(after)
      if (late) {
        this.log(`reminder ${reminder.id} came due while the gateway was down; too late to announce`)
        continue
      }
      this.log(`${reminder.task ? 'task' : 'reminder'} ${reminder.id} is due`)
      try {
        this.options.onDue(fired)
      } catch (error) {
        this.log(`reminder ${reminder.id}: announcing failed: ${(error as Error).stack ?? error}`)
      }
    }
    const next = this.store.nextReminderDue()
    if (next === undefined) return
    this.timer = setTimeout(() => this.check(), Math.min(Math.max(next - this.now(), 0), MAX_SLEEP_MS))
    this.timer.unref()
  }
}

/** A repeat needs a time to repeat from. */
function checkRepeat(reminder: Reminder): void {
  if (reminder.repeat && reminder.dueAt === undefined) throw new ReminderInvalid('a repeating reminder needs a time (dueAt)')
}

/**
 * The first occurrence after `after`, counting from `dueAt` in the gateway's local time (so 09:00
 * stays 09:00 across daylight saving). Occurrences missed while the gateway was away are skipped.
 */
export function nextOccurrence(dueAt: number, repeat: ReminderRepeat, after: number): number {
  const d = new Date(dueAt)
  const day = d.getDate()
  for (let i = 0; i < 100_000; i++) {
    switch (repeat) {
      case 'daily':
        d.setDate(d.getDate() + 1)
        break
      case 'weekdays':
        do d.setDate(d.getDate() + 1)
        while (d.getDay() === 0 || d.getDay() === 6)
        break
      case 'weekly':
        d.setDate(d.getDate() + 7)
        break
      case 'monthly': {
        // The same day of the month; the last day in shorter months.
        const month = d.getMonth() + 1
        d.setDate(1)
        d.setMonth(month)
        const last = new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate()
        d.setDate(Math.min(day, last))
        break
      }
    }
    if (d.getTime() > after) return d.getTime()
  }
  return after + 24 * 60 * 60_000
}

function setOptional<K extends 'notes' | 'dueDate' | 'dueAt' | 'completedAt' | 'task' | 'repeat'>(reminder: Reminder, key: K, value: Reminder[K] | undefined): void {
  if (value === undefined) delete reminder[key]
  else reminder[key] = value
}
