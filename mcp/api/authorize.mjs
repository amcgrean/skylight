import { deps } from '../lib/config.mjs';
import { authorizeGet, authorizePost } from '../lib/oauth.mjs';

export const GET = (req) => authorizeGet(req, deps(req));
export const POST = (req) => authorizePost(req, deps(req));
