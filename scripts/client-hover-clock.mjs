// Use a fresh context, before mounting the fixture. Driver latency must never
// consume the remaining dwell or crossing time between pointer events.
export async function pauseHoverClock(page) {
  // Preserve native frames so a negative assertion can observe a React commit
  // or compositor scroll without advancing any more application timers.
  const frame = await page.evaluateHandle(() => requestAnimationFrame.bind(window))
  await page.clock.install({ time: new Date('2025-01-01T00:00:00Z') })
  await page.clock.pauseAt(new Date('2025-01-01T01:00:00Z'))
  return async milliseconds => {
    await page.clock.runFor(milliseconds)
    await frame.evaluate(raf => new Promise(resolve => raf(() => raf(resolve))))
  }
}
