"use strict";

// Browser tests without real waiting. The scraper's pauses move a virtual clock (Node's Date and the
// page's own timers together), so a read deadline depends only on the pauses the scraper asked for,
// never on how busy the machine is. Use one page at a time: all pages share the clock.
const { mock } = require("node:test");

function withVirtualTime(browser) {
  mock.timers.enable({ apis: ["Date"], now: Date.now() });
  return {
    newContext: async (options) => {
      const context = await browser.newContext(options);
      const newPage = context.newPage.bind(context);
      context.newPage = async () => {
        const page = await newPage();
        await page.clock.install();
        page.waitForTimeout = async (ms) => {
          mock.timers.tick(ms);
          await page.clock.runFor(ms);
        };
        return page;
      };
      return context;
    },
    close: async () => {
      mock.timers.reset();
      await browser.close();
    }
  };
}

module.exports = { withVirtualTime };
