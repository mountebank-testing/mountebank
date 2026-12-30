'use strict';

const net = require('net'),
    fs = require('fs').promises,
    path = require('path'),
    errors = require('../../util/errors');

async function loadMessages (folder) {
    if (!process.env.MB_POP3_ROOT || path.isAbsolute(folder)) {
        throw errors.ValidationError('Expected a relative POP3 preload directory');
    }
    const root = await fs.realpath(process.env.MB_POP3_ROOT),
        dir = await fs.realpath(path.resolve(root, folder)),
        relative = path.relative(root, dir);
    if (relative.split(path.sep)[0] === '..' || path.isAbsolute(relative)) {
        throw errors.ValidationError('Invalid POP3 preload directory');
    }

    const files = await fs.readdir(dir, { withFileTypes: true }),
        names = files.filter(file => file.isFile() && /\.eml$/i.test(file.name)).map(file => file.name).sort();
    return Promise.all(names.map(async (name, index) => {
        const raw = await fs.readFile(path.join(dir, name), 'latin1'),
            data = raw.replace(/\r?\n/g, '\r\n');
        return { uid: String(index + 1), data: data.endsWith('\r\n') ? data : data + '\r\n' };
    }));
}

function session (socket, boxes, record) {
    let username, box, pending = '', finished = false;
    const removed = new Set(),
        send = line => socket.write(line + '\r\n', 'latin1'),
        ok = value => send('+OK ' + (value || '')),
        fail = () => send('-ERR invalid command or state'),
        multiline = data => {
            ok();
            send(data.replace(/(^|\r\n)\./g, '$1..') + '.');
        };

    function release () {
        if (box) {
            box.locked = false;
            box = undefined;
        }
    }
    socket.on('close', release);

    async function execute (line) {
        const [verb, ...args] = line.split(' '),
            command = verb.toUpperCase(),
            number = Number(args[0]),
            request = { ip: socket.remoteAddress, command };
        if (['RETR', 'TOP', 'DELE', 'LIST', 'UIDL'].includes(command) && Number.isSafeInteger(number)) {
            request.message = number;
        }
        const result = await record(request);
        if (socket.destroyed || (result && result.blocked)) {
            return socket.destroy();
        }
        return dispatch(command, args);
    }

    function dispatch (command, args) {
        if (command === 'QUIT' && !args.length) {
            if (box) {
                box.messages = box.messages.filter(message => !removed.has(message));
            }
            release();
            finished = true;
            return socket.end('+OK bye\r\n');
        }
        if (command === 'CAPA' && !args.length) {
            return multiline('USER\r\nUIDL\r\nTOP\r\n');
        }
        return box ? transaction(command, args) : login(command, args);
    }

    function login (command, args) {
        if (command === 'USER' && args.length === 1) {
            username = args[0];
            return ok();
        }
        const candidate = boxes.get(username);
        username = undefined;
        if (command === 'PASS' && candidate && !candidate.locked && candidate.password === args.join(' ')) {
            box = candidate;
            box.locked = true;
            return ok();
        }
        return fail();
    }

    function transaction (command, args) {
        const number = Number(args[0]),
            messages = box.messages,
            available = messages.filter(item => !removed.has(item)),
            message = messages[number - 1],
            entry = (item, i) => (i + 1) + ' ' + (command === 'LIST' ? item.data.length : item.uid);
        return args.length ? single(command, args, message, entry) : list(command, messages, available, entry);
    }

    function list (command, messages, available, entry) {
        switch (command) {
            case 'NOOP': return ok();
            case 'RSET':
                removed.clear();
                return ok();
            case 'STAT': return ok(available.length + ' ' + available.reduce((sum, item) => sum + item.data.length, 0));
            case 'UIDL':
            case 'LIST': return multiline(messages.map((item, i) => (removed.has(item) ? '' : entry(item, i) + '\r\n')).join(''));
            default: return fail();
        }
    }

    function single (command, args, message, entry) {
        if (!/^[1-9]\d*$/.test(args[0]) || !message || removed.has(message) || args.length !== (command === 'TOP' ? 2 : 1)) {
            return fail();
        }
        return respond(command, args, message, entry);
    }

    function respond (command, args, message, entry) {
        switch (command) {
            case 'LIST':
            case 'UIDL': return ok(entry(message, Number(args[0]) - 1));
            case 'DELE':
                removed.add(message);
                return ok();
            case 'RETR': return multiline(message.data);
            case 'TOP': {
                if (!/^\d+$/.test(args[1])) {
                    return fail();
                }
                const lines = message.data.slice(0, -2).split('\r\n'),
                    boundary = lines.indexOf('');
                return multiline(lines.slice(0, boundary + 1 + Number(args[1])).join('\r\n') + '\r\n');
            }
            default: return fail();
        }
    }

    socket.on('error', () => socket.destroy());
    socket.setTimeout(600000, () => socket.destroy());
    socket.setEncoding('utf8');
    socket.on('data', async chunk => {
        socket.pause();
        pending += chunk;
        try {
            while (!finished && !socket.destroyed && pending.includes('\n')) {
                const end = pending.indexOf('\n');
                if (Buffer.byteLength(pending.slice(0, end)) > 511) {
                    return socket.destroy();
                }
                const line = pending.slice(0, end).replace(/\r$/, '');
                pending = pending.slice(end + 1);
                await execute(line);
            }
            if (Buffer.byteLength(pending) > 511) {
                return socket.destroy();
            }
            return socket.resume();
        }
        catch (error) {
            return socket.destroy();
        }
    });
    ok('POP3 ready');
}

async function create (options, logger, record) {
    const boxes = new Map(), sockets = new Set();
    if (!Array.isArray(options.mailboxes) || !options.mailboxes.length) {
        throw errors.ValidationError('Expected POP3 mailboxes');
    }
    for (const config of options.mailboxes) {
        validateUser(config, boxes);
        let messages = [];
        if (typeof config.preload !== 'undefined') {
            try {
                messages = await loadMessages(config.preload);
            }
            catch (error) {
                throw errors.ValidationError('Check MB_POP3_ROOT and POP3 preload directory');
            }
        }
        boxes.set(config.username, { password: config.password, messages });
    }
    const server = net.createServer(socket => {
        sockets.add(socket);
        socket.on('close', () => sockets.delete(socket));
        session(socket, boxes, record);
    });
    return new Promise((resolve, reject) => {
        server.on('error', error => reject(error.code === 'EADDRINUSE' ? errors.ResourceConflictError('Port in use') : error));
        server.listen(options.port || 0, options.host, () => resolve({
            port: server.address().port,
            metadata: { mailboxes: options.mailboxes.map(({ username, preload }) => ({ username, preload })) },
            proxy: {},
            close (callback) {
                server.close(callback);
                sockets.forEach(socket => socket.destroy());
            }
        }));
    });
}

function validateUser (config, boxes) {
    if (!config || typeof config.username !== 'string' || !/^\S+$/.test(config.username) || boxes.has(config.username) ||
            typeof config.password !== 'string' || !/^[^\r\n]+$/.test(config.password)) {
        throw errors.ValidationError('Expected unique POP3 users with test passwords');
    }
}

module.exports = { create, testRequest: { command: 'STAT' }, testProxyResponse: {} };
