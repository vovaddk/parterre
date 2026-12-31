import { defineMiddleware } from 'astro:middleware';
import { SITE_URL } from 'astro:env/server';
import { can, PAGE_PERMISSIONS } from './server/permissions.ts';
import { fromAnotherSite } from './server/same-origin.ts';

const under = (path: string, prefix: string) => path === prefix || path.startsWith(`${prefix}/`);

export const onRequest = defineMiddleware(async (context, next) => {
  if (context.isPrerendered) return next();
  if (fromAnotherSite(context.request, new URL(SITE_URL).origin))
    return new Response('This form was sent from another site.', { status: 403 });
  // PostgreSQL cannot store a zero byte, so no address with one leads anywhere.
  if (context.request.url.includes('%00')) return new Response('There is no such page.', { status: 400 });
  const path = context.url.pathname;
  const forStaff = (under(path, '/staff') || under(path, '/door') || under(path, '/api/door')) && path !== '/staff/login';

  if (forStaff) {
    const { currentStaff } = await import('./server/guard.ts');
    const staff = await currentStaff(context);
    const wantsJson = path.startsWith('/api/');
    if (!staff) {
      if (wantsJson) return Response.json({ error: 'login' }, { status: 401 });
      return context.redirect(`/staff/login?next=${encodeURIComponent(path)}`, 303);
    }
    const rule = PAGE_PERMISSIONS.filter(([prefix]) => under(path, prefix)).sort((a, b) => b[0].length - a[0].length)[0];
    if (rule && !can(staff.role, rule[1])) {
      if (wantsJson) return Response.json({ error: 'role' }, { status: 403 });
      return new Response('Your role does not allow this page.', { status: 403 });
    }
    context.locals.staff = staff;
  }

  const response = await next();
  const { headers } = response;
  headers.set('X-Content-Type-Options', 'nosniff');
  headers.set('X-Frame-Options', 'DENY');
  headers.set('Permissions-Policy', `camera=${under(path, '/door') ? '(self)' : '()'}, microphone=(), geolocation=()`);
  // An order's address is its key, so it must not reach another site or stay in a shared cache.
  // ("no-referrer" would also turn the Origin of our own forms into "null".)
  headers.set('Referrer-Policy', 'same-origin');
  if (under(path, '/orders') || forStaff) headers.set('Cache-Control', 'no-store');
  if (context.url.protocol === 'https:' || context.request.headers.get('x-forwarded-proto') === 'https')
    headers.set('Strict-Transport-Security', 'max-age=31536000');
  return response;
});
