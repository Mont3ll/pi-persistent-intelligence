import { test, expect } from "bun:test";
import { offlineCommandTransport, type OfflineCommand } from "../../src/semantic-promotion-command";
import { existsSync } from "node:fs";

function fixture(script: string): OfflineCommand {
  return {
    executable: process.execPath, args: ["-e", "process.stdin.on('end',()=>{" + script + "});process.stdin.resume()"],
    offlineFixtureOnly: true, timeoutMs: 5000, approveCanonicalContext: () => true,
    target: {provider:"fixture",model:"fake",destination:"local",retention:"none"},
    worker: {root:"/fixture",projectId:"test",lane:"fact",experimentalSyntheticOnly:true,
      maxAssessments:3,approved:()=>true}
  };
}
test("preserves canonical text and stage", async () => {
  const cmd = offlineCommandTransport(fixture("process.stdout.write('  '+process.env.PI_R4_OFFLINE_STAGE+'  ')"));
  expect(await cmd.exchange("canonical","{}",new AbortController().signal)).toBe("  canonical  ");
});
test("removes private directory", async () => {
  const cmd = offlineCommandTransport(fixture("process.stdout.write(JSON.stringify([process.cwd(),!!process.env.PI_R4_PI_API_KEY]))"));
  const [dir, key] = JSON.parse(await cmd.exchange("review","{}",new AbortController().signal));
  expect(key).toBe(false);
  expect(existsSync(dir)).toBe(false);
});
test("requires absolute fixture command", () => {
  expect(() => offlineCommandTransport({...fixture(""),executable:"relative"})).toThrow();
});
for (const script of ["process.exit(2)", "process.stdout.write('x'.repeat(16001))", "process.stdout.write(Buffer.from([255]))"]) {
  test("reject child output / " + script, async () => {
    const cmd = offlineCommandTransport(fixture(script));
    await expect(cmd.exchange("primary","{}",new AbortController().signal)).rejects.toThrow();
  });
}
test("already cancelled request cannot launch", async () => {
  const controller = new AbortController();
  controller.abort();
  await expect(offlineCommandTransport(fixture("")).exchange("guarded","{}",controller.signal)).rejects.toThrow();
});
