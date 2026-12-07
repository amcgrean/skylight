import { deps, preflight } from '../lib/config.mjs';
import { handleMcp } from '../lib/server.mjs';

const handle = (req) => handleMcp(req, deps(req));
export { handle as GET, handle as POST, handle as DELETE };
export const OPTIONS = preflight;
