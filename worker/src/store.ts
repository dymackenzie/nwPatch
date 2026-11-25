import { OPEN_STATES, type State } from "./tickets.ts";

export type Message = {
  id: string;
  channel: string;
  ts: string;
  thread_ts: string | null;
  user: string;
  text: string;
  files: string;
  target: string;
  source: "qa_thread" | "channel" | "shortcut";
  triaged_at: string | null;
  created_at: string;
};

export type Ticket = {
  id: string;
  message_id: string;
  target: string;
  area: string | null;
  kind: string;
  state: State;
  section: string | null;
  device: string | null;
  browser: string | null;
  viewport: string | null;
  summary: string;
  item: string;
  duplicate_of: string | null;
  needs_art: number;
  force: number;
  channel: string | null;
  thread_ts: string | null;
  post_ts: string | null;
  claimed_by: string | null;
  branch: string | null;
  pr_number: number | null;
  pr_url: string | null;
  pr_opened_at: string | null;
  preview_url: string | null;
  preview_warned: number;
  cost_usd: number;
  error: string | null;
  digested_at: string | null;
  also: string;
  inputs: string | null;
  run_id: string | null;
  created_at: string;
  updated_at: string;
};

export type Grant = {
  hash: string;
  ticket: string;
  run_id: string;
  expires: number;
  cap: number;
  spent: number;
  uploads_left: number;
};

export type QaThread = { channel: string; ts: string; target: string; registered_by: string };

export const TICKET_FIELDS = [
  "area",
  "kind",
  "state",
  "section",
  "device",
  "browser",
  "viewport",
  "summary",
  "item",
  "duplicate_of",
  "needs_art",
  "force",
  "channel",
  "thread_ts",
  "post_ts",
  "claimed_by",
  "branch",
  "pr_number",
  "pr_url",
  "pr_opened_at",
  "preview_url",
  "preview_warned",
  "error",
  "digested_at",
  "also",
] as const satisfies (keyof Ticket)[];

export type TicketPatch = Partial<Pick<Ticket, (typeof TICKET_FIELDS)[number]>>;
export type NewTicket = Pick<Ticket, "message_id" | "target" | "kind" | "state" | "summary"> &
  TicketPatch;

export type TicketQuery = {
  target?: string;
  open?: boolean;
  undigested?: boolean;
  message_id?: string;
};

// The one storage seam: D1 now, Postgres later when this moves onto the platform box.
export interface Store {
  insertMessage(m: Omit<Message, "triaged_at" | "created_at">): Promise<boolean>;
  getMessage(id: string): Promise<Message | null>;
  markTriaged(id: string): Promise<void>;
  addQaThread(t: QaThread): Promise<void>;
  getQaThread(channel: string, ts: string): Promise<QaThread | null>;
  createTicket(t: NewTicket): Promise<Ticket>;
  getTicket(id: string): Promise<Ticket | null>;
  updateTicket(id: string, patch: TicketPatch): Promise<Ticket | null>;
  listTickets(q: TicketQuery): Promise<Ticket[]>;
  ticketsInThread(channel: string, threadTs: string): Promise<Ticket[]>;
  ticketsForItem(channel: string, ts: string): Promise<Ticket[]>;
  ticketByPr(target: string, pr: number): Promise<Ticket | null>;
  addCost(id: string, target: string, usd: number): Promise<void>;
  spentToday(target: string): Promise<number>;
  getSetting(key: string): Promise<string | null>;
  setSetting(key: string, value: string): Promise<void>;
  setInputs(ticket: string, inputs: string): Promise<void>;
  bindRun(runId: string, ticket: string): Promise<boolean>;
  createGrant(g: Grant): Promise<void>;
  getGrant(hash: string): Promise<Grant | null>;
  spendGrant(hash: string, usd: number): Promise<void>;
  useUpload(hash: string): Promise<boolean>;
}

const now = () => new Date().toISOString();
export const today = () => now().slice(0, 10);

function newId() {
  const bytes = crypto.getRandomValues(new Uint8Array(6));
  return Array.from(bytes, (b) => "abcdefghjkmnpqrstuvwxyz23456789"[b % 31]).join("");
}

export class D1Store implements Store {
  private db: D1Database;

  constructor(db: D1Database) {
    this.db = db;
  }

  async insertMessage(m: Omit<Message, "triaged_at" | "created_at">) {
    const r = await this.db
      .prepare(
        "insert or ignore into messages (id, channel, ts, thread_ts, user, text, files, target, source, created_at) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .bind(m.id, m.channel, m.ts, m.thread_ts, m.user, m.text, m.files, m.target, m.source, now())
      .run();
    return r.meta.changes > 0;
  }

  getMessage(id: string) {
    return this.db.prepare("select * from messages where id = ?").bind(id).first<Message>();
  }

  async markTriaged(id: string) {
    await this.db.prepare("update messages set triaged_at = ? where id = ?").bind(now(), id).run();
  }

  async addQaThread(t: QaThread) {
    await this.db
      .prepare(
        "insert or replace into qa_threads (channel, ts, target, registered_by, created_at) values (?, ?, ?, ?, ?)",
      )
      .bind(t.channel, t.ts, t.target, t.registered_by, now())
      .run();
  }

  getQaThread(channel: string, ts: string) {
    return this.db
      .prepare("select * from qa_threads where channel = ? and ts = ?")
      .bind(channel, ts)
      .first<QaThread>();
  }

  async createTicket(t: NewTicket) {
    const row = { ...t, id: newId(), created_at: now(), updated_at: now() };
    const cols = Object.keys(row);
    await this.db
      .prepare(
        `insert into tickets (${cols.join(", ")}) values (${cols.map(() => "?").join(", ")})`,
      )
      .bind(...Object.values(row))
      .run();
    return (await this.getTicket(row.id)) as Ticket;
  }

  getTicket(id: string) {
    return this.db.prepare("select * from tickets where id = ?").bind(id).first<Ticket>();
  }

  async updateTicket(id: string, patch: TicketPatch) {
    const cols = Object.keys(patch).filter((k) => (TICKET_FIELDS as readonly string[]).includes(k));
    if (cols.length) {
      const sets = [...cols.map((c) => `${c} = ?`), "updated_at = ?"].join(", ");
      const values = cols.map((c) => patch[c as keyof TicketPatch] ?? null);
      await this.db
        .prepare(`update tickets set ${sets} where id = ?`)
        .bind(...values, now(), id)
        .run();
    }
    return this.getTicket(id);
  }

  async listTickets(q: TicketQuery) {
    const where: string[] = [];
    const args: unknown[] = [];
    if (q.target) {
      where.push("target = ?");
      args.push(q.target);
    }
    if (q.message_id) {
      where.push("message_id = ?");
      args.push(q.message_id);
    }
    if (q.open) where.push(`state in (${OPEN_STATES.map((s) => `'${s}'`).join(", ")})`);
    if (q.undigested) where.push("digested_at is null");
    const sql = `select * from tickets ${where.length ? `where ${where.join(" and ")}` : ""} order by created_at limit 500`;
    return (
      await this.db
        .prepare(sql)
        .bind(...args)
        .all<Ticket>()
    ).results;
  }

  async ticketsInThread(channel: string, threadTs: string) {
    return (
      await this.db
        .prepare("select * from tickets where channel = ? and thread_ts = ?")
        .bind(channel, threadTs)
        .all<Ticket>()
    ).results;
  }

  async ticketsForItem(channel: string, ts: string) {
    return (
      await this.db
        .prepare("select * from tickets where (channel = ? and post_ts = ?) or message_id = ?")
        .bind(channel, ts, `${channel}-${ts}`)
        .all<Ticket>()
    ).results;
  }

  ticketByPr(target: string, pr: number) {
    return this.db
      .prepare("select * from tickets where target = ? and pr_number = ?")
      .bind(target, pr)
      .first<Ticket>();
  }

  async addCost(id: string, target: string, usd: number) {
    await this.db.batch([
      this.db
        .prepare("update tickets set cost_usd = cost_usd + ?, updated_at = ? where id = ?")
        .bind(usd, now(), id),
      this.db
        .prepare(
          "insert into spend (day, target, usd) values (?, ?, ?) on conflict (day, target) do update set usd = usd + excluded.usd",
        )
        .bind(today(), target, usd),
    ]);
  }

  async spentToday(target: string) {
    const r = await this.db
      .prepare("select usd from spend where day = ? and target = ?")
      .bind(today(), target)
      .first<{ usd: number }>();
    return r?.usd ?? 0;
  }

  async getSetting(key: string) {
    const r = await this.db
      .prepare("select value from settings where key = ?")
      .bind(key)
      .first<{ value: string }>();
    return r?.value ?? null;
  }

  async setSetting(key: string, value: string) {
    await this.db
      .prepare("insert or replace into settings (key, value) values (?, ?)")
      .bind(key, value)
      .run();
  }

  // A new prepare clears the old run's claim, so a Retry's run can take the ticket.
  async setInputs(ticket: string, inputs: string) {
    await this.db
      .prepare("update tickets set inputs = ?, run_id = null, updated_at = ? where id = ?")
      .bind(inputs, now(), ticket)
      .run();
  }

  // First claim wins: a run gets one ticket and a ticket one run (re-run attempts keep both).
  async bindRun(runId: string, ticket: string) {
    await this.db
      .prepare("insert or ignore into runs (run_id, ticket) values (?, ?)")
      .bind(runId, ticket)
      .run();
    const bound = await this.db
      .prepare("select ticket from runs where run_id = ?")
      .bind(runId)
      .first<{ ticket: string }>();
    if (bound?.ticket !== ticket) return false;
    const r = await this.db
      .prepare("update tickets set run_id = ? where id = ? and (run_id is null or run_id = ?)")
      .bind(runId, ticket, runId)
      .run();
    return r.meta.changes > 0;
  }

  async createGrant(g: Grant) {
    await this.db
      .prepare(
        "insert into grants (hash, ticket, run_id, expires, cap, spent, uploads_left) values (?, ?, ?, ?, ?, ?, ?)",
      )
      .bind(g.hash, g.ticket, g.run_id, g.expires, g.cap, g.spent, g.uploads_left)
      .run();
  }

  getGrant(hash: string) {
    return this.db.prepare("select * from grants where hash = ?").bind(hash).first<Grant>();
  }

  async spendGrant(hash: string, usd: number) {
    await this.db
      .prepare("update grants set spent = spent + ? where hash = ?")
      .bind(usd, hash)
      .run();
  }

  async useUpload(hash: string) {
    const r = await this.db
      .prepare(
        "update grants set uploads_left = uploads_left - 1 where hash = ? and uploads_left > 0",
      )
      .bind(hash)
      .run();
    return r.meta.changes > 0;
  }
}
