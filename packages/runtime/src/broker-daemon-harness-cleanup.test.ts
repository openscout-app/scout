import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";

import { bundledBrokerDaemonDirectory, createBrokerDaemonTestHarness } from "./test-helpers/broker-daemon-harness.test";

const directories: string[] = [];

// Two suites stand in for two test files sharing one runner process.
for (const suite of ["first", "second"]) {
  describe(`${suite} suite using the broker harness`, () => {
    const broker = createBrokerDaemonTestHarness();

    test("starts a broker from a bundle on disk", async () => {
      const { baseUrl } = await broker.startBroker();
      expect((await fetch(`${baseUrl}/health`)).ok).toBe(true);
      const directory = bundledBrokerDaemonDirectory();
      expect(directory && existsSync(directory)).toBe(true);
      directories.push(directory!);
    }, 30_000);
  });

  test(`the ${suite} suite leaves no bundle behind`, () => {
    expect(bundledBrokerDaemonDirectory()).toBeNull();
    expect(existsSync(directories.at(-1)!)).toBe(false);
  });
}
