import { Composer } from 'grammy';
import * as api from '../api-client.js';

export const summaryFeature = new Composer();

summaryFeature.command('summary', async (ctx) => {
  console.log(`[bot] /summary from ${ctx.from?.first_name || 'unknown'}`);
  await ctx.reply('Generating daily summary for all groups...');
  try {
    const result = await api.triggerDailySummary();
    console.log(`[bot] /summary done: ${result.groupsSummarized} groups`);
    let reply = `Done! ${result.groupsSummarized} group(s) summarized.`;
    if (result.errors.length > 0) {
      reply += `\n\nErrors:\n${result.errors.join('\n')}`;
    }
    await ctx.reply(reply);
  } catch (err) {
    console.error('[bot] /summary error:', err);
    await ctx.reply(`Error: ${err instanceof Error ? err.message : String(err)}`);
  }
});
