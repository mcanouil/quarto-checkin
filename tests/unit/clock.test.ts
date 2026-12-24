import { expect, test } from "vitest";
import { systemClock } from "../../src/browser/clock";

const wait = (delay: number) => new Promise((resolve) => setTimeout(resolve, delay));

test("a delay above the limit of the browser does not run at once", async () => {
  let runs = 0;
  const cancel = systemClock.after(2 ** 31, () => runs++);
  await wait(20);
  cancel();
  expect(runs).toBe(0);
});

test("a cancelled delay does not run", async () => {
  let runs = 0;
  systemClock.after(5, () => runs++);
  systemClock.after(5, () => (runs += 10))();
  await wait(20);
  expect(runs).toBe(1);
});
