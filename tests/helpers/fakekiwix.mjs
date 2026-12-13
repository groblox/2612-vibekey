// Stands in for kiwix-serve: same arguments, and a page that lists the files it was given.
import fs from 'node:fs';
import http from 'node:http';

const args = process.argv.slice(2);
const files = args.filter((a) => !a.startsWith('--'));
fs.appendFileSync('starts.log', `${JSON.stringify(args)}\n`);
for (const f of files) fs.accessSync(f);
http.createServer((_req, res) => res.end(files.join())).listen(Number(args.find((a) => a.startsWith('--port=')).slice(7)), '127.0.0.1');
