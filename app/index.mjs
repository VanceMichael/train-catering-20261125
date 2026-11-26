import { pathToFileURL } from 'node:url';
import { createApp } from './server.mjs';

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const stateFile = process.env.APP_STATE ?? '.local/catering.json';
  const port = Number(process.env.PORT ?? 4318);
  const server = createApp(stateFile);
  server.listen(port, '0.0.0.0', () => {
    console.log(JSON.stringify({
      message: '列车餐饮业务服务已启动',
      port: server.address().port,
      stateFile,
      health: `http://127.0.0.1:${server.address().port}/health`
    }));
  });
}
