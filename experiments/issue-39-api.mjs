import { createServer } from 'node:http';
import { existsSync } from 'node:fs';

createServer((req, res) => {
  if (req.headers.authorization?.split(' ')[1] !== 'fixture-value') res.statusCode = 401;
  res.setHeader('Content-Type', 'application/json');
  if (existsSync(process.env.HOME + '/limited')) {
    res.setHeader('X-OAuth-Scopes', 'gist, read:org, repo, workflow');
    if (req.url === '/user/emails') {
      res.setHeader('X-Accepted-OAuth-Scopes', 'user, user:email');
      res.statusCode = 404;
      res.end(JSON.stringify({ message: 'Not Found' }));
      return;
    }
  }
  res.end(JSON.stringify(req.url === '/user/emails' ?
    [{ email: 'fixture@example.test', primary: true }] : { login: 'fixture', id: 123, email: null }));
}).listen(process.env.HOME + '/api.sock');
