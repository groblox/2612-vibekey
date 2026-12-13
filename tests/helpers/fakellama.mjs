// Stands in for llama.cpp's server: same arguments, and answers that show what it was sent. Files in its folder
// change how it behaves: `no-graphics` (stops unless told to use the processor alone), `slow` (never finishes).
import fs from 'node:fs';
import http from 'node:http';

const args = process.argv.slice(2);
const after = (name) => args[args.indexOf(name) + 1];
fs.appendFileSync('starts.log', `${JSON.stringify(args)}\n`);
if (fs.existsSync('no-graphics') && after('--device') !== 'none') {
  console.error('ErrorOutOfDeviceMemory');
  process.exit(1);
}
if (fs.existsSync('broken')) {
  console.error('cannot load the model');
  process.exit(1);
}
for (const f of [after('-m'), after('--mmproj')]) fs.accessSync(f);

http
  .createServer(async (req, res) => {
    if (req.url === '/health') return res.end('{}');
    if (req.headers.authorization !== `Bearer ${process.env.LLAMA_API_KEY}`) return res.writeHead(401).end('no key');
    let body = '';
    for await (const c of req) body += c;
    const [image, text] = JSON.parse(body).messages[0].content;
    const size = Buffer.from(image.image_url.url.split(',')[1], 'base64').length;
    const answer = /^Locate every/.test(text.text) ? '```json\n[{"bbox_2d":[100,250,500,750],"label":"cat"},{"bbox_2d":[100,250,500,750]},{"bbox_2d":[600,0,1001,90' : /^What is shown/.test(text.text) ? `**Tabby cat** (${size} bytes)` : `You asked: ${text.text}`;
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    for (const word of answer.split(/(?<= )/)) {
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: word } }] })}\n\n`);
      await new Promise((r) => setTimeout(r, 10));
    }
    if (!fs.existsSync('slow')) res.end('data: [DONE]\n\n');
  })
  .listen(Number(after('--port')), '127.0.0.1');
