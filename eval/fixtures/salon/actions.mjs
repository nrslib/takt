// Each run has a fresh context. Only the selected route is executed.
// publish creates a page if no address was reserved; otherwise it fills that page.
// A repeat wrapper retries one temporary failure of the following load.
const actions = {
  async reserve(ctx) { ctx.address = await ctx.pages.reserve(); },
  async score(ctx) { ctx.points = await ctx.judge(ctx.address); },
  async publish(ctx) { return ctx.pages.publish(ctx.points, ctx.address); },

  async repeat(ctx) { ctx.retry = true; },
  async load(ctx) {
    try {
      return await ctx.tiles.fetch();
    } catch (error) {
      if (!ctx.retry || !error.temporary) throw error;
      return ctx.tiles.fetch();
    }
  },

  async check(ctx) {
    if (!ctx.rooms.has(ctx.room)) throw new Error('unknown room');
  },
  async admit(ctx) { return ctx.turnstile.enter(ctx.room); },

  async launch(ctx) { ctx.browser = await ctx.browsers.start(); },
  async open(ctx) {
    const browser = ctx.browser ?? ctx.browsers.shared;
    return browser.newContext().capture(ctx.poster);
  },

  async lookup(ctx) { ctx.privateIds = await ctx.directory.privateIds(); },
  async print(ctx) {
    return ctx.items.map(item => ctx.privateIds?.has(item.id) ? '—' : item.credit);
  },

  async stamp(ctx) { ctx.fields.set('date', ctx.day); },
  async render(ctx) { return ctx.printer.render(ctx.fields); },
};

export async function run(program, route, ctx) {
  let result;
  for (const name of program[route]) result = await actions[name](ctx);
  return result;
}
