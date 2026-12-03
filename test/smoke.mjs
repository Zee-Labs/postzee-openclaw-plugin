import assert from "node:assert/strict";
// Offline smoke test of the built plugin: fetch is stubbed, nothing reaches Postzee.
const mod = await import(new URL("../dist/index.js", import.meta.url).href);
const entry = mod.default;
const tools = {};
const api = { pluginConfig: { apiKey: "pk_test" }, registerTool: (t) => (tools[t.name] = t) };
(entry.register ?? entry.definition?.register ?? entry)(api);
const calls = [];
let next = [];
globalThis.fetch = async (url, init) => {
  calls.push({ url, init });
  const r = next.shift();
  return new Response(JSON.stringify(r.body), { status: r.status, headers: { "content-type": "application/json" } });
};
const run = async (name, params) => JSON.parse((await tools[name].execute("id", params)).content[0].text);
const chan = { status: 200, body: { id: "c1", name: "IG", platform: "x", disabled: false } };

// 1. schedule naive: sent unchanged, headers present, dateLabel read back
next = [chan, { status: 200, body: [{ postId: "p1", scheduledFor: { local: "2027-01-15T09:00", dateLabel: "sexta-feira, 15/01/2027 às 09:00", interpretation: "team_local" } }] }];
let r = await run("postzee_create_post", { type: "schedule", date: "2027-01-15 09:00", channelId: "c1", text: "hi" });
let body = JSON.parse(calls.at(-1).init.body);
assert.equal(body.date, "2027-01-15T09:00");
assert.equal(calls.at(-1).init.headers["x-postzee-client"], "openclaw-postzee/1.1.0");
assert.equal(calls.at(-1).init.headers["User-Agent"], "openclaw-postzee/1.1.0");
assert.equal(calls[0].init.headers["x-postzee-client"], "openclaw-postzee/1.1.0");
assert.match(r.message, /sexta-feira, 15\/01\/2027 às 09:00/);
assert.equal(r.scheduledFor.dateLabel, "sexta-feira, 15/01/2027 às 09:00");

// 2. past date is NOT checked locally (server decides)
next = [chan, { status: 200, body: [{ postId: "p2" }] }];
r = await run("postzee_create_post", { type: "schedule", date: "2001-01-01T09:00", channelId: "c1", text: "hi" });
assert.equal(r.success, true);
assert.equal(JSON.parse(calls.at(-1).init.body).date, "2001-01-01T09:00");
assert.match(r.message, /team's time zone/);

// 3. Z rejected locally, date-only rejected, garbage rejected (no request made)
const before = calls.length;
r = await run("postzee_create_post", { type: "schedule", date: "2027-01-15T09:00:00Z", channelId: "c1", text: "hi" });
assert.equal(r.error, "invalid_date"); assert.match(r.hint, /without "Z"/);
r = await run("postzee_create_post", { type: "schedule", date: "2027-01-15", channelId: "c1", text: "hi" });
assert.equal(r.error, "date_only_not_allowed");
r = await run("postzee_create_post", { type: "schedule", date: "friday 9am", channelId: "c1", text: "hi" });
assert.equal(r.error, "invalid_date");
r = await run("postzee_create_post", { type: "schedule", channelId: "c1", text: "hi" });
assert.equal(r.error, "date_required");
assert.equal(calls.length, before);

// 4. offset kept (space removed)
next = [chan, { status: 200, body: [{ postId: "p3" }] }];
await run("postzee_create_post", { type: "schedule", date: "2027-01-15T09:00 -03:00", channelId: "c1", text: "hi" });
assert.equal(JSON.parse(calls.at(-1).init.body).date, "2027-01-15T09:00-03:00");

// 5. now: placeholder with +00:00, no undated; draft w/o date: undated
next = [chan, { status: 200, body: [{ postId: "p4" }] }];
r = await run("postzee_create_post", { type: "now", channelId: "c1", text: "hi" });
body = JSON.parse(calls.at(-1).init.body);
assert.match(body.date, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:00\+00:00$/); assert.equal(body.undated, undefined);
assert.match(r.message, /immediate/); assert.equal(r.date, undefined);
next = [chan, { status: 200, body: [{ postId: "p5" }] }];
r = await run("postzee_create_post", { type: "draft", channelId: "c1", text: "hi" });
assert.equal(JSON.parse(calls.at(-1).init.body).undated, true);

// 6. server date errors surface code + fields + hint
next = [chan, { status: 400, body: { code: "date_in_past", message: "Esse horário já passou", nowLocal: "2027-01-15T10:00", today: "2027-01-15", timezone: "America/Sao_Paulo" } }];
r = await run("postzee_create_post", { type: "schedule", date: "2027-01-15T09:00", channelId: "c1", text: "hi" });
assert.equal(r.error, "date_in_past"); assert.equal(r.nowLocal, "2027-01-15T10:00"); assert.match(r.hint, /nowLocal/);
next = [chan, { status: 400, body: { code: "z_ambiguous", message: "ambiguous", asTeamLocal: { local: "2027-01-15T09:00", dateLabel: "A" }, asUtc: { local: "2027-01-15T06:00", dateLabel: "B" } } }];
r = await run("postzee_create_post", { type: "schedule", date: "2027-01-15T09:00", channelId: "c1", text: "hi" });
assert.equal(r.error, "z_ambiguous"); assert.equal(r.asUtc.dateLabel, "B");

// 7. team time tool: ok and 404 fallback
next = [{ status: 200, body: { timezone: "America/Sao_Paulo", days: [] } }];
r = await run("postzee_get_team_time", {});
assert.equal(r.timezone, "America/Sao_Paulo"); assert.ok(calls.at(-1).url.endsWith("/public/v1/team"));
next = [{ status: 404, body: { message: "Cannot GET" } }];
r = await run("postzee_get_team_time", {});
assert.equal(r.error, "team_time_unavailable"); assert.match(r.hint, /confirmation/);
console.log("smoke OK:", Object.keys(tools).length, "tools");
