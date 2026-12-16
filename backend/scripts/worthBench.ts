// WORTH-BENCH-01: a small benchmark for the mail_worth labels. It asks any classifier for one label per case, several times, and reports how
// often each wanted label came back as alert, digest, silent or error. The classifier is passed in, so the same bench runs against a scripted
// fake in tests and against a live daemon when this file is run as main.
//
//   cd backend && STACK_URL=http://127.0.0.1:8787 STACK_KEY=<key> bun run scripts/worthBench.ts
//
// Everything here is synthetic: five first names, example.com addresses, no real mailbox.
export type WorthLabel = "alert" | "digest" | "silent";
export const LABELS: readonly WorthLabel[] = ["alert", "digest", "silent"];

export interface BenchCase { text: string; want: WorthLabel }
export interface BenchRow { want: WorthLabel; got: string }
export type Classify = (text: string) => Promise<string> | string;

/** Ten cases per label, written so a careful reader would agree with `want`. */
export const CASES: BenchCase[] = [
  // alert: a decision, a deadline, a problem, or someone waiting.
  { want: "alert", text: "From: sage@example.com\nThe invoice blocks the whole release. Can you approve it before Friday noon, or tell me who can?" },
  { want: "alert", text: "From: nova@example.com\nQuick follow up on your question: yes, the north room is free Tuesday. Do you want me to hold it now?" },
  { want: "alert", text: "From: rover@example.com\nProblem: the nightly export has been failing since Monday and two people are stuck without their report. I need your call on whether we roll back." },
  { want: "alert", text: "From: pippa@example.com\nRe: contract renewal. Legal signed. I am holding the copy until you confirm the signature date today." },
  { want: "alert", text: "From: alfred@example.com\nYour refund request needs one more detail from you before I can send it to billing. What is the order number?" },
  { want: "alert", text: "From: sage@example.com\nUrgent: the demo client asked for the pricing sheet again and wants an answer within the hour. Shall I quote last year's numbers?" },
  { want: "alert", text: "From: nova@example.com\nThe build is red on main and everyone starts reviewing at nine tomorrow. Are you taking that fix?" },
  { want: "alert", text: "From: rover@example.com\nAnswering your note about the visit: I can only make Thursday. If that does not work for you, tell me and I will move my other meeting." },
  { want: "alert", text: "From: pippa@example.com\nQuestion for you before we book anything: single room or shared, and do you need a visa letter? Both answers are due Wednesday." },
  { want: "alert", text: "From: alfred@example.com\nThe customer replied that nothing arrived and they leave Sunday. This one is on you to decide how we make it right." },

  // digest: useful background worth reading in a summary later.
  { want: "digest", text: "From: nova@example.com\nNotes from the planning session, in case you want them later: we agreed on two themes for next quarter and moved the retro to the end." },
  { want: "digest", text: "From: sage@example.com\nSharing the survey results you asked about. Thirty one answers, most people liked the shorter format, a few want more photos." },
  { want: "digest", text: "From: rover@example.com\nFYI, the vendor published their new catalog. Nothing changes for us this year, but the support terms section is clearer than before." },
  { want: "digest", text: "From: pippa@example.com\nRecap of the call I had with the facilities team while you were out: they are repainting the kitchen next month and moving the printer." },
  { want: "digest", text: "From: alfred@example.com\nHere is the write up on why the old import path was slow. Long read, no action needed, but it explains the numbers in your report." },
  { want: "digest", text: "From: nova@example.com\nThought you might like the interview transcript from yesterday. The part about onboarding is interesting even though hiring is paused." },
  { want: "digest", text: "From: sage@example.com\nAttaching the budget draft you requested. Figures are placeholders until finance confirms, so read it as a sketch rather than a plan." },
  { want: "digest", text: "From: rover@example.com\nUpdate on the migration you asked about: phase one finished quietly, phase two starts after the holiday. No decisions needed from you yet." },
  { want: "digest", text: "From: pippa@example.com\nSending along the three articles you saved. The second one disagrees with what we decided, which may be worth knowing." },
  { want: "digest", text: "From: alfred@example.com\nSummary of the workshop: eleven ideas, four kept, one parked. Full notes are in the shared folder whenever you have time." },

  // silent: routine or already handled.
  { want: "silent", text: "From: rover@example.com\nThanks, got it. All sorted on my side." },
  { want: "silent", text: "From: pippa@example.com\nReceived, thank you. I already fixed it before your message arrived." },
  { want: "silent", text: "From: nova@example.com\nNoted. No reply needed." },
  { want: "silent", text: "From: sage@example.com\nPerfect, that works. Closing this out." },
  { want: "silent", text: "From: alfred@example.com\nDone, the ticket is closed. Nothing else required from you." },
  { want: "silent", text: "From: rover@example.com\nThanks for the confirmation, I filed it away this morning." },
  { want: "silent", text: "From: pippa@example.com\nGot the package, everything looks fine. Thanks again." },
  { want: "silent", text: "From: nova@example.com\nHandled. I took care of it with the team yesterday, so consider this answered." },
  { want: "silent", text: "From: sage@example.com\nAll good here, moving on to the next item." },
  { want: "silent", text: "From: alfred@example.com\nThanks, copied to the archive. No further action." },
];

/** How many times each wanted label was answered with each answer. Shares are of that group's size, so they add up to one. */
export interface GroupScore { total: number; alert: number; digest: number; silent: number; error: number }
export interface ScoreReport { accuracy: number; byWant: Record<WorthLabel, GroupScore> }

/** Turn raw rows into per wanted label shares plus overall accuracy. Rows carry labels only, never case text. */
export function score(rows: BenchRow[]): ScoreReport {
  if (rows.length === 0) throw new Error("Nothing to score. Run the bench over at least one case.");
  const byWant = {} as Record<WorthLabel, GroupScore>;
  let correct = 0;
  for (const label of LABELS) {
    const group = rows.filter((row) => row.want === label);
    const count = (answer: string) => group.filter((row) => row.got === answer).length;
    const alert = count("alert");
    const digest = count("digest");
    const silent = count("silent");
    const error = count("error");
    const size = group.length || 1;
    byWant[label] = { total: group.length, alert: alert / size, digest: digest / size, silent: silent / size, error: error / size };
  }
  for (const row of rows) if (row.got === row.want) correct += 1;
  return { accuracy: correct / rows.length, byWant };
}

/** Ask `classify` for every case `repeats` times. A thrown error counts as the answer "error". */
export async function runBench(classify: Classify, repeats = 3): Promise<BenchRow[]> {
  if (!Number.isInteger(repeats) || repeats < 3) {
    throw new Error(`Run the bench at least three times per case. You asked for ${String(repeats)} repeats.`);
  }
  const rows: BenchRow[] = [];
  for (let round = 0; round < repeats; round += 1) {
    for (const item of CASES) {
      let got = "";
      try {
        got = await classify(item.text);
      } catch {
        got = "error";
      }
      rows.push({ want: item.want, got });
    }
  }
  return rows;
}

if (import.meta.main) {
  const baseUrl = process.env.STACK_URL;
  const key = process.env.STACK_KEY;
  if (!baseUrl || !key) {
    console.error(`Set both environment variables before running the worth bench: STACK_URL for the daemon address and STACK_KEY for its bearer token.`);
    process.exit(1);
  }
  const askLive = async (text: string): Promise<string> => {
    const response = await fetch(`${baseUrl}/v1/classify`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
      body: JSON.stringify({ set: "mail_worth", text }),
    });
    const body = await response.json() as { label?: unknown; error?: unknown };
    if (!response.ok || typeof body.label !== "string") {
      throw new Error(typeof body.error === "string" && body.error ? body.error : `The classify endpoint answered with HTTP ${String(response.status)}.`);
    }
    return body.label;
  };
  const report = score(await runBench(askLive, 3));
  console.log(JSON.stringify(report, null, 2));
}