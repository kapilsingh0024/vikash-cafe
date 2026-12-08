import https from 'node:https';
import { EventEmitter } from 'node:events';
import { appendFileSync } from 'node:fs';

if (process.env.MOCK_RAZORPAY === '1') {
  const refunds = new Map();
  https.request = (options, callback) => {
    if (options.hostname !== 'api.razorpay.com' || !String(options.path).endsWith('/refund')) {
      throw new Error('Unexpected HTTPS request in Razorpay test mock');
    }
    let body = '';
    const request = new EventEmitter();
    request.setTimeout = () => request;
    request.write = chunk => { body += chunk; };
    request.end = () => {
      const key = options.headers['X-Refund-Idempotency'];
      const prior = refunds.get(key);
      appendFileSync(process.env.MOCK_RAZORPAY_LOG, JSON.stringify({ key, body, duplicate: !!prior }) + '\n');
      const result = prior || { status: 'pending', refund: { id: `rfnd_${key}` } };
      refunds.set(key, result);
      const response = new EventEmitter();
      response.setEncoding = () => {};
      response.statusCode = prior?.status === 'pending' ? 409 : 200;
      callback(response);
      const complete = () => {
        response.emit('data', JSON.stringify(response.statusCode === 200 ? result.refund : { error: 'Refund request is still processing' }));
        response.emit('end');
      };
      if (!prior) {
        setTimeout(() => {
          result.status = 'complete';
          complete();
        }, 250);
      } else {
        setImmediate(complete);
      }
    };
    return request;
  };
}
