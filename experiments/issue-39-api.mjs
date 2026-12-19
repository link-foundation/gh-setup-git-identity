import { createServer } from 'node:http';
createServer((req, res) => {
  if (req.headers.authorization?.split(' ')[1] !== 'fixture-value') res.statusCode = 401;
  res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify(req.url === '/user/emails' ?
    [{ email: 'fixture@example.test', primary: true }] : { login: 'fixture' }));
}).listen(process.env.HOME + '/api.sock');
