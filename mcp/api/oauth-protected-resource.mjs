import { originOf, preflight } from '../lib/config.mjs';
import { resourceMetadata } from '../lib/oauth.mjs';

export const GET = (req) => resourceMetadata(originOf(req));
export const OPTIONS = preflight;
