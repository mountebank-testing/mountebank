'use strict';

const assert = require('assert'),
    net = require('net'),
    api = require('../../api').create();

describe('pop3 imposter', () => {
    afterEach(async () => {
        await api.del('/imposters');
    });

    it('rejects an empty mailbox configuration', async () => {
        const response = await api.post('/imposters', { protocol: 'pop3', mailboxes: [] });
        assert.strictEqual(response.statusCode, 400);
    });

    it('assigns a port, serves an empty inbox and records commands without credentials', async () => {
        const response = await api.createImposter({
                protocol: 'pop3',
                recordRequests: true,
                mailboxes: [{ username: 'reader', password: 'fixture' }]
            }),
            port = response.body.port;
        assert.ok(port > 0);
        const result = await new Promise((resolve, reject) => {
            const socket = net.connect(port, '127.0.0.1');
            let reply = '';
            socket.on('error', reject);
            socket.on('data', data => { reply += data; });
            socket.on('end', () => resolve(reply));
            socket.write('USER reader\r\nPASS fixture\r\nSTAT\r\nQUIT\r\n');
        });
        assert.ok(result.includes('+OK 0 0\r\n'));
        const saved = await api.get('/imposters/' + port);
        assert.deepStrictEqual(saved.body.requests.map(request => request.command), ['USER', 'PASS', 'STAT', 'QUIT']);
        assert.ok(!JSON.stringify(saved.body).includes('fixture'));
    });
});
