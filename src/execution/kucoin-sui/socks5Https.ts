import net from 'node:net';
import tls from 'node:tls';
import https from 'node:https';

export function parseSocks5ProxyUrl(value: string) {
    try {
        const u = new URL(value);
        const port = Number(u.port);
        if (u.protocol === 'socks5h:' && u.hostname && Number.isInteger(port) && port >= 1 && port <= 65535 && !u.username && !u.password)
            return { host: u.hostname, port };
    }
    catch { }
    throw Error('invalid proxy');
}

export function openSocks5Tunnel(proxy: string, host: string, port = 443, timeout = 10000) {
    const endpoint = parseSocks5ProxyUrl(proxy);
    return new Promise<net.Socket>((resolve, reject) => {
        if (!/^[a-z0-9.-]{1,255}$/i.test(host))
            return reject(Error('invalid host'));
        const socket = net.connect(endpoint);
        let buffer = Buffer.alloc(0), greeting = true;
        function fail() { clearTimeout(timer); socket.destroy(); reject(Error('proxy failure')); }
        const timer = setTimeout(fail, timeout);
        socket.on('error', fail).once('close', fail).once('connect', () => socket.write(Buffer.from([5, 1, 0])));
        socket.on('data', function receive(chunk: Buffer) {
            buffer = Buffer.concat([buffer, chunk]);
            if (buffer.length < 2)
                return;
            if (buffer[0] !== 5 || buffer[1] !== 0)
                return fail();
            if (greeting) {
                greeting = false;
                if (buffer.length !== 2)
                    return fail();
                buffer = Buffer.alloc(0);
                socket.write(Buffer.from([5, 1, 0, 3, host.length, ...Buffer.from(host), port >> 8, port & 255]));
                return;
            }
            if (buffer.length < 5)
                return;
            const n = buffer[3] === 1 ? 10 : buffer[3] === 4 ? 22 : buffer[3] === 3 ? 7 + buffer[4] : 0;
            if (!n || buffer[2])
                return fail();
            if (buffer.length < n)
                return;
            clearTimeout(timer);
            socket.pause().off('data', receive).off('close', fail);
            socket.unshift(buffer.subarray(n));
            socket.off('error', fail);
            resolve(socket);
        });
    });
}
export type Transport = (method: string, path: string, headers: Record<string, string>, body: string) => Promise<{
    status: number;
    headers: Record<string, unknown>;
    body: string;
}>;

function transport(proxy: string | null, timeout = 10000): Transport {
    return async (method, path, headers, body) => {
        const host = 'api.kucoin.com';
        const socket = proxy === null ? undefined : await openSocks5Tunnel(proxy, host, 443, timeout);
        return new Promise((resolve, reject) => {
            const agent = new https.Agent();
            if (socket) agent.createConnection = () => tls.connect({ socket, servername: host, rejectUnauthorized: true });
            const timer = setTimeout(fail, timeout);
            function fail() { clearTimeout(timer); socket?.destroy(); agent.destroy(); reject(Error('HTTPS failure')); }
            try {
                https.request({ agent, rejectUnauthorized: true, host, path, method,
                    headers: { ...headers, 'Content-Length': Buffer.byteLength(body) } }, res => {
                    const chunks: Buffer[] = [];
                    let bytes = 0;
                    res.on('error', fail).on('data', (chunk: Buffer) => {
                        bytes += chunk.length;
                        if (bytes > 4000000) return fail();
                        chunks.push(chunk);
                    }).on('end', () => {
                        clearTimeout(timer);
                        agent.destroy();
                        resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') });
                    });
                }).on('error', fail).end(body);
            }
            catch {
                fail();
            }
        });
    };
}

export const DIRECT_KUCOIN_PROXY = 'direct'
export function createDirectHttpsTransport(timeout = 10000): Transport {
    return transport(null, timeout)
}
export function createSocks5HttpsTransport(proxy: string, timeout = 10000): Transport {
    return transport(proxy, timeout)
}
export function createKucoinHttpsTransport(proxy: string, timeout = 10000): Transport {
    return proxy === DIRECT_KUCOIN_PROXY ? createDirectHttpsTransport(timeout) : createSocks5HttpsTransport(proxy, timeout)
}
