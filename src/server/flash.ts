import type { AstroGlobal } from 'astro';
import type { ActionClient } from 'astro:actions';
import { errorText } from '../lib/words.ts';

interface Outcome {
  redirect?: Response;
  problem?: string | undefined;
  notice?: string | undefined;
}

/**
 * What the last form on a staff page led to. A success is kept in the session
 * and followed by a redirect, so reloading the page does not repeat the action.
 */
export async function lastResult(
  page: AstroGlobal,
  // biome-ignore lint/suspicious/noExplicitAny: every staff action that answers with a message fits here
  candidates: ActionClient<any, 'form', any>[],
): Promise<Outcome> {
  for (const action of candidates) {
    const result = page.getActionResult(action) as { data?: { message: string }; error?: Error } | undefined;
    if (result?.error) return { problem: errorText(result.error) };
    if (result?.data) {
      page.session?.set('flash', result.data.message);
      return { redirect: page.redirect(page.url.pathname, 303) };
    }
  }
  const notice = await page.session?.get('flash');
  if (notice) page.session?.delete('flash');
  return { notice };
}
