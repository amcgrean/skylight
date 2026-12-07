import { originOf } from '../lib/config.mjs';
import { homePage } from '../lib/page.mjs';

export const GET = (req) => new Response(homePage(originOf(req)), { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
