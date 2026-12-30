'use strict';

const assert = require('assert'),
    fs = require('fs').promises,
    os = require('os'),
    path = require('path'),
    net = require('net'),
    pop3 = require('../../src/models/pop3/pop3Server');

describe('POP3 fixtures', () => {
    let root, original, server, records;

    function create (preload, record = async request => records.push(request)) {
        return pop3.create({
            host: '127.0.0.1',
            mailboxes: [{ username: 'user', password: 'fixture', preload }]
        }, {}, record);
    }

    beforeEach(async () => {
        original = process.env.MB_POP3_ROOT;
        root = await fs.mkdtemp(path.join(os.tmpdir(), 'mail-'));
        process.env.MB_POP3_ROOT = root;
        records = [];
        await fs.writeFile(path.join(root, '1.eml'), 'Subject: test\n\n.body\n');
        server = await create('.');
    });

    afterEach(async () => {
        if (original === undefined) {
            delete process.env.MB_POP3_ROOT;
        }
        else {
            process.env.MB_POP3_ROOT = original;
        }
        await new Promise(resolve => server.close(resolve));
        await fs.rm(root, { recursive: true });
    });

    function exchange (commands) {
        return new Promise((resolve, reject) => {
            const socket = net.connect(server.port, '127.0.0.1');
            let data = '';
            socket.on('data', chunk => { data += chunk; });
            socket.on('error', reject);
            socket.on('end', () => resolve(data));
            socket.write('USER user\r\n' + commands + '\r\nQUIT\r\n');
        });
    }

    it('preserves message framing and hides passwords in recordings', async () => {
        const reply = await exchange('PASS fixture\r\nRETR 1');
        assert.ok(reply.includes('Subject: test\r\n\r\n..body\r\n.\r\n'));
        assert.ok(!JSON.stringify(records).includes('fixture'));
    });

    it('rejects incorrect credentials', async () => {
        const reply = await exchange('PASS wrong\r\nRETR 1');
        assert.ok(reply.includes('-ERR'));
        assert.ok(!reply.includes('Subject:'));
    });

    it('commits only pending deletions at QUIT', async () => {
        await exchange('PASS fixture\r\nDELE 1\r\nRSET');
        assert.ok((await exchange('PASS fixture\r\nRETR 1\r\nDELE 1')).includes('Subject:'));
        assert.ok((await exchange('PASS fixture\r\nSTAT')).includes('+OK 0 0'));
    });

    it('rejects directories outside the root', async () => {
        await assert.rejects(create('..'), error => error.code === 'bad data');
    });

    it('reports octets before dot stuffing and supports single and multi-line listings', async () => {
        const reply = await exchange('PASS fixture\r\nSTAT\r\nLIST\r\nLIST 1\r\nUIDL\r\nUIDL 1\r\nNOOP');
        assert.ok(reply.includes('+OK 1 24\r\n+OK \r\n1 24\r\n.\r\n+OK 1 24\r\n'));
        assert.ok(reply.includes('1 1\r\n.\r\n+OK 1 1\r\n+OK \r\n'));
    });

    it('returns headers and the requested number of body lines', async () => {
        const reply = await exchange('CAPA\r\nPASS fixture\r\nTOP 1 0\r\nTOP 1 1');
        assert.ok(reply.includes('USER\r\nUIDL\r\nTOP\r\n.\r\n'));
        assert.ok(reply.includes('Subject: test\r\n\r\n.\r\n'));
        assert.ok(reply.includes('Subject: test\r\n\r\n..body\r\n.\r\n'));
    });

    it('rejects invalid command sequences, arguments and deleted messages', async () => {
        const invalid = ['RETR 0', 'TOP 1 -1', 'TOP 1', 'LIST 2', 'RETR 1 2', 'DELE 1', 'RETR 1'],
            reply = await exchange('STAT\r\nUSER user\r\nPASS fixture\r\nXYZ 1\r\nDELE 1\r\n' + invalid.join('\r\n'));
        assert.strictEqual(reply.match(/-ERR/g).length, invalid.length + 2);
    });

    it('keeps original UIDLs after renumbering and leaves fixture bytes unchanged', async () => {
        await fs.writeFile(path.join(root, '2.EML'), 'Subject: café\r\n\r\nbody');
        await fs.writeFile(path.join(root, '3.txt'), 'ignored');
        await new Promise(resolve => server.close(resolve));
        server = await create('.');
        const reply = await exchange('PASS fixture\r\nDELE 1\r\nUIDL');
        assert.ok(reply.includes('\r\n2 2\r\n.\r\n'));
        const next = await exchange('PASS fixture\r\nUIDL 1\r\nRETR 1');
        assert.ok(next.includes('+OK 1 2\r\n'));
        assert.ok(next.includes('Subject: café\r\n\r\nbody\r\n.'));
        assert.strictEqual(await fs.readFile(path.join(root, '1.eml'), 'utf8'), 'Subject: test\n\n.body\n');
    });

    it('locks a mailbox and rolls back DELE when the connection drops', async () => {
        const socket = net.connect(server.port, '127.0.0.1'),
            lines = require('readline').createInterface({ input: socket })[Symbol.asyncIterator](),
            next = async () => (await lines.next()).value;
        await next();
        socket.write('us');
        socket.write('er user\r\npass fixture\r\ndele 1\r\nstat\r\n');
        await next();
        await next();
        await next();
        assert.strictEqual(await next(), '+OK 0 0');
        assert.ok((await exchange('PASS fixture')).includes('-ERR'));
        socket.end();
        await next();
        assert.ok((await exchange('PASS fixture\r\nSTAT')).includes('+OK 1 24'));
    });

    it('rejects missing and duplicate users', async () => {
        const user = { username: 'reader', password: 'test' };
        for (const mailboxes of [undefined, [], [null], [{}], [user, user], [{ username: 'reader' }]]) {
            await assert.rejects(pop3.create({ mailboxes }), error => error.code === 'bad data');
        }
    });

    it('requires explicit opt-in for disk fixtures', async () => {
        delete process.env.MB_POP3_ROOT;
        await assert.rejects(create('.'), error => error.code === 'bad data');
    });

    it('rejects an occupied port', async () => {
        await assert.rejects(pop3.create({
            host: '127.0.0.1', port: server.port, mailboxes: [{ username: 'reader', password: 'test' }]
        }), error => error.code === 'resource conflict');
    });

    it('rejects invalid TOP counts and unknown commands before deletion', async () => {
        const reply = await exchange('PASS fixture\r\nTOP 1 -1\r\nUNKNOWN\r\nUNKNOWN 1');
        assert.strictEqual(reply.match(/-ERR/g).length, 3);
    });

    function disconnectAfter (input) {
        return new Promise((resolve, reject) => {
            const socket = net.connect(server.port, '127.0.0.1');
            let reply = '';
            socket.on('error', reject);
            socket.on('data', chunk => { reply += chunk; });
            socket.on('end', () => resolve(reply));
            socket.write(input);
        });
    }

    it('closes oversized lines with and without a terminator', async () => {
        for (const suffix of ['', '\r\n']) {
            assert.strictEqual(await disconnectAfter('a'.repeat(512) + suffix), '+OK POP3 ready\r\n');
        }
    });

    it('stops processing on a blocked IP or a recording failure', async () => {
        for (const record of [async () => ({ blocked: true }), async () => { throw Error('unavailable'); }]) {
            await new Promise(server.close);
            server = await create('.', record);
            const reply = await disconnectAfter('USER user\r\nPASS fixture\r\nRETR 1\r\n');
            assert.strictEqual(reply, '+OK POP3 ready\r\n');
        }
    });

    it('closes open sessions on shutdown and accepts a fixed port', async () => {
        const port = server.port,
            socket = net.connect(port, '127.0.0.1'),
            closed = new Promise(resolve => socket.on('close', resolve));
        await new Promise(resolve => socket.once('data', resolve));
        await new Promise(resolve => server.close(resolve));
        await closed;
        server = await pop3.create({
            host: '127.0.0.1', port, mailboxes: [{ username: 'reader', password: 'test' }]
        });
        assert.strictEqual(server.port, port);
    });
});
