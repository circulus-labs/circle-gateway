// The user's reminders: kept here (not in the agent container) so every device can read and tick
// them off while the agent is away or asleep. The agent reads and writes the same list through
// the agent entry (circle-plugins' @circle/dsh-reminders).
//
// A reminder with a time (`dueAt`) fires once: when it comes, `onDue` gets it (the conversation
// records a `reminder_due` event and asks the agent to tell the user). Ones that came due while
// the gateway was down fire on start if they are recent; older ones are marked as fired quietly.
import { randomUUID } from 'node:crypto'
import type { Reminder, ReminderInput } from '@circle/protocol'
import type { Store } from './store.js'

export interface RemindersOptions {
  store: Store
  /** A reminder was added, changed (including fired) or removed (`deleted`). */
  onChange: (reminder: Reminder, deleted?: boolean) => void
  /** A timed reminder came due. */
  onDue: (reminder: Reminder) => void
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
    }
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
    this.store.putReminder(next)
    this.options.onChange(next)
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
      const fired: Reminder = { ...reminder, firedAt: now }
      this.store.putReminder(fired)
      this.options.onChange(fired)
      if (now - reminder.dueAt! > LATE_GRACE_MS) {
        this.log(`reminder ${reminder.id} came due while the gateway was down; too late to announce`)
        continue
      }
      this.log(`reminder ${reminder.id} is due`)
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

function setOptional<K extends 'notes' | 'dueDate' | 'dueAt' | 'completedAt'>(reminder: Reminder, key: K, value: Reminder[K] | undefined): void {
  if (value === undefined) delete reminder[key]
  else reminder[key] = value
}
