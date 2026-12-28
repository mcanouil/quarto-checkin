// The time, as a value that a test can replace.

export interface Clock {
  now(): number;
  /** Runs once after the delay. Returns the function that cancels it. */
  after(delay: number, run: () => void): () => void;
}

/** A browser runs a longer delay at once. */
const LONGEST = 2 ** 31 - 1;

export const systemClock: Clock = {
  now: () => Date.now(),
  after(delay, run) {
    let timer: ReturnType<typeof setTimeout>;
    const wait = (left: number) => {
      timer = setTimeout(() => (left > LONGEST ? wait(left - LONGEST) : run()), Math.min(left, LONGEST));
    };
    wait(delay);
    return () => clearTimeout(timer);
  },
};
