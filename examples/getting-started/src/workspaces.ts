// Run from examples/getting-started with Bun. Add --linux for real commands.
import { strict as assert } from "node:assert";
import { chmod, mkdtemp } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { createSandbox } from "@opencoredev/sandbox-sdk";
import { memory } from "@opencoredev/sandbox-sdk/memory";
import type { Provider } from "@opencoredev/sandbox-sdk/provider";
import { createRecorder, openReplay } from "@opencoredev/sandbox-sdk/replay";
import { workspaceStore } from "@opencoredev/sandbox-sdk/workspaces";
import { bubblewrap } from "./bubblewrap.js";

const linux = process.argv.includes("--linux");
const provider: Provider = linux ? bubblewrap() : memory();
const directory = await mkdtemp(join(homedir(), ".sandbox-example-"));

await chmod(directory, 0o700);

const store = workspaceStore({ dir: join(directory, "saves") });
const file = join(directory, "session.replay");
const recorder = createRecorder({ file });
const network = "none";
const capture = { quiescent: true };

async function runExample() {
  await using box = await createSandbox(provider, {
    network,
    onEvent: recorder.onEvent,
  });

  const original = `def can_accept(invite, now):
    if invite["revoked"]:
        return False

    return True
`;

  const updated = `def can_accept(invite, now):
    if invite["revoked"]:
        return False

    end = invite.get("expires_at")
    if end is None:
        return True

    return now < end
`;

  await box.files.write("invites.py", original);
  await box.files.write("legacy_invites.py", "def can_accept(invite):\n    return True\n");

  const change = await store.begin(box, { ...capture, label: "Reject expired invitations" });

  await box.files.write("invites.py", updated);
  await box.files.remove("legacy_invites.py");
  await box.files.write(
    "test_invites.py",
    `import unittest
from invites import can_accept


class InviteTests(unittest.TestCase):
    def test_expired(self):
        self.assertFalse(can_accept({"revoked": False, "expires_at": 9}, 10))

    def test_at_deadline(self):
        self.assertFalse(can_accept({"revoked": False, "expires_at": 10}, 10))

    def test_active(self):
        self.assertTrue(can_accept({"revoked": False, "expires_at": 11}, 10))

    def test_revoked(self):
        self.assertFalse(can_accept({"revoked": True}, 10))

    def test_no_expiry(self):
        self.assertTrue(can_accept({"revoked": False}, 10))
`,
  );

  const diff = await change.finish();

  console.log(
    "Changes",
    diff.changes.map(({ kind, path }) => [kind, path]),
  );

  const worker = await box.start("echo ready; sleep 120", {
    name: "invitation-worker",
    ready: { log: /ready/ },
  });

  try {
    const result = await box.run(linux ? "python3 -B -m unittest test_invites" : "cat invites.py");

    assert.ok(result.ok);
    console.log(result.output.trim());
  } finally {
    await worker.stop();
  }

  if (linux) {
    // Inspect the original files in a separate machine. Never rewind the running application.
    const recovered = await store.recover(provider, diff.id, { network });
    await using before = recovered.box;

    assert.equal(await before.files.read("invites.py"), original);
    assert.equal(await box.files.read("invites.py"), updated);
  } else {
    const result = await store.undo(box, diff.id);

    assert.equal(result.kind, "undone");
    assert.equal(await box.files.read("invites.py"), original);
  }

  const save = await store.save(box, capture);

  await box.destroy();

  const recovered = await store.recover(provider, save.id, { network });
  await using fresh = recovered.box;

  assert.equal(await fresh.files.read("invites.py"), linux ? updated : original);
  console.log("Recovered", recovered.files, "files in a new sandbox.");
}

try {
  await runExample();
} finally {
  await recorder.close();
}

const replay = await openReplay(file);

console.log("Recorded", replay.frames.length, "events in", file);

console.log("Workspace records are in", join(directory, "saves"));
