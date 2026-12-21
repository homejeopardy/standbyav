/* Standby AV: the link to the phone remote. Messages go through public MQTT relays over
   secure WebSockets (the same ones the class announcer uses), so the phone can be on any
   network, even mobile data. Both relays are used at once; duplicates are dropped.
   This is a small MQTT 3.1.1 client: connect, subscribe, publish (QoS 0) and keep-alive.
   The relays are public: anyone who knows a room code can join that room. */
'use strict';

const Relay = (() => {
  const RELAYS = ['wss://broker.hivemq.com:8884/mqtt', 'wss://broker.emqx.io:8084/mqtt'];
  const enc = new TextEncoder(), dec = new TextDecoder();
  const rid = () => Math.random().toString(36).slice(2, 10);

  const lenBytes = n => { const b = []; do { let d = n % 128; n = Math.floor(n / 128); if (n > 0) d |= 128; b.push(d); } while (n > 0); return b; };
  const str = s => { const u = enc.encode(s); return [u.length >> 8, u.length & 255, ...u]; };
  const packet = (type, body) => new Uint8Array([type, ...lenBytes(body.length), ...body]);

  function client(url, topic, subs, onMsg, onState) {
    let ws = null, alive = false, timer = null, ping = null, closed = false, buf = new Uint8Array(0);
    const open = () => {
      if (closed) return;
      try { ws = new WebSocket(url, ['mqtt']); } catch (e) { retry(); return; }
      ws.binaryType = 'arraybuffer';
      ws.onopen = () => {
        const id = 'sav-' + rid();
        // CONNECT: protocol "MQTT" level 4, clean session, keep-alive 30 s
        ws.send(packet(0x10, [...str('MQTT'), 4, 0x02, 0, 30, ...str(id)]));
      };
      ws.onmessage = e => { const a = new Uint8Array(e.data), b = new Uint8Array(buf.length + a.length); b.set(buf); b.set(a, buf.length); buf = b; read(); };
      ws.onclose = () => { alive = false; clearInterval(ping); onState(); retry(); };
      ws.onerror = () => { };
    };
    const retry = () => { if (!closed) { clearTimeout(timer); timer = setTimeout(open, 3000); } };
    function read() {
      while (buf.length >= 2) {
        let mul = 1, len = 0, i = 1, d;
        do { if (i >= buf.length) return; d = buf[i++]; len += (d & 127) * mul; mul *= 128; } while (d & 128);
        if (buf.length < i + len) return;
        const type = buf[0] >> 4, flags = buf[0] & 15, body = buf.slice(i, i + len);
        buf = buf.slice(i + len);
        if (type === 2) {   // CONNACK
          if (body[1] !== 0) { ws.close(); return; }
          alive = true; onState();
          const f = subs.flatMap(x => [...str(topic + x), 0]);
          ws.send(packet(0x82, [0, 1, ...f]));   // SUBSCRIBE, QoS 0, one or more filters
          clearInterval(ping); ping = setInterval(() => { try { ws.send(new Uint8Array([0xC0, 0])); } catch (e) { } }, 20000);
        } else if (type === 3) {   // PUBLISH
          const tl = (body[0] << 8) | body[1], t = dec.decode(body.slice(2, 2 + tl));
          const qos = (flags >> 1) & 3;   // we only subscribe at QoS 0
          const payload = body.slice(2 + tl + (qos ? 2 : 0));
          onMsg(t.slice(topic.length), dec.decode(payload));
        }
      }
    }
    open();
    return {
      get alive() { return alive; },
      publish(t, text) { if (!alive) return false; try { ws.send(packet(0x30, [...str(topic + t), ...enc.encode(text)])); return true; } catch (e) { return false; } },
      close() { closed = true; clearTimeout(timer); clearInterval(ping); try { ws?.close(); } catch (e) { } }
    };
  }

  /** Every message is one small JSON object; we never send more than this (see docs/protocols.md). */
  const MAX = 32 * 1024;

  /** join(room, onMessage(type, data), onStatus(connected), opts) -> { send(type, data), close(), connected }
      type is the rest of the topic after the room, e.g. "cmd" or "p/<projector>/frame".
      opts.subs: topic filters inside the room to listen to (default ['#'] = everything). */
  function join(room, onMessage, onStatus, opts = {}) {
    const topic = `standby-av/v1/${room}/`, seen = new Set();
    const got = (type, text) => {
      let m; try { m = JSON.parse(text); } catch (e) { return; }
      if (!m || !m.mid || seen.has(m.mid)) return;
      seen.add(m.mid); if (seen.size > 400) seen.delete(seen.values().next().value);
      onMessage(type, m);
    };
    const report = () => onStatus && onStatus(cs.some(c => c.alive));
    const cs = RELAYS.map(u => client(u, topic, opts.subs || ['#'], got, report));
    return {
      send(type, data) {
        const m = Object.assign({}, data, { mid: rid() + rid(), ts: Date.now() });
        seen.add(m.mid);
        const text = JSON.stringify(m);
        if (text.length > MAX && enc.encode(text).length > MAX) { console.warn('Relay: message too big, not sent', type, text.length); return false; }
        return cs.map(c => c.publish(type, text)).some(Boolean);
      },
      get connected() { return cs.some(c => c.alive); },
      close() { cs.forEach(c => c.close()); }
    };
  }

  const LETTERS = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
  const newRoom = () => Array.from({ length: 8 }, () => LETTERS[Math.floor(Math.random() * LETTERS.length)]).join('');
  return { join, newRoom, MAX };
})();
