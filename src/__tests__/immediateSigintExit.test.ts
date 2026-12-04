import { describe, it, expect, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { installImmediateSigintExit } from '../app/cli/immediateSigintExit.js';

class FakeStdin extends EventEmitter {
  isTTY = true;
  isRaw = false;
  paused = false;
  setEncoding = vi.fn();

  setRawMode(mode: boolean): void {
    this.isRaw = mode;
  }

  resume(): void {
    this.paused = false;
  }

  pause(): void {
    this.paused = true;
    this.emit('pause');
  }
}

class FakeProcess extends EventEmitter {
  pid = 1234;
  stdin = new FakeStdin();
}

function install(commandName: string, runtime: FakeProcess): void {
  installImmediateSigintExit(
    commandName,
    runtime as unknown as Parameters<typeof installImmediateSigintExit>[1],
  );
}

describe('installImmediateSigintExit', () => {
  it('run では raw mode の Ctrl+C を SIGINT に流す', () => {
    const runtime = new FakeProcess();
    const sigintListener = vi.fn();
    runtime.on('SIGINT', sigintListener);

    install('run', runtime);

    expect(runtime.stdin.isRaw).toBe(true);
    runtime.stdin.emit('data', Buffer.from('\u0003', 'utf-8'));

    expect(sigintListener).toHaveBeenCalledTimes(1);
  });

  it('run では Kitty keyboard protocol の Ctrl+C を SIGINT に流す', () => {
    const runtime = new FakeProcess();
    const sigintListener = vi.fn();
    runtime.on('SIGINT', sigintListener);

    install('run', runtime);
    runtime.stdin.emit('data', Buffer.from('\x1b[99;5u', 'utf-8'));

    expect(sigintListener).toHaveBeenCalledTimes(1);
  });

  it('分割された Kitty keyboard protocol の Ctrl+C も検出する', () => {
    const runtime = new FakeProcess();
    const sigintListener = vi.fn();
    runtime.on('SIGINT', sigintListener);

    install('run', runtime);
    runtime.stdin.emit('data', Buffer.from('\x1b[99;', 'utf-8'));
    runtime.stdin.emit('data', Buffer.from('5u', 'utf-8'));

    expect(sigintListener).toHaveBeenCalledTimes(1);
  });

  it('Kitty keyboard protocol の Ctrl+C release は SIGINT に流さない', () => {
    const runtime = new FakeProcess();
    const sigintListener = vi.fn();
    runtime.on('SIGINT', sigintListener);

    install('run', runtime);
    runtime.stdin.emit('data', Buffer.from('\x1b[99;5:3u', 'utf-8'));

    expect(sigintListener).not.toHaveBeenCalled();
  });

  it('watch では複数回の Ctrl+C をそのまま SIGINT に流す', () => {
    const runtime = new FakeProcess();
    const sigintListener = vi.fn();
    runtime.on('SIGINT', sigintListener);

    install('watch', runtime);

    runtime.stdin.emit('data', Buffer.from('\u0003', 'utf-8'));
    runtime.stdin.emit('data', Buffer.from('\u0003', 'utf-8'));

    expect(sigintListener).toHaveBeenCalledTimes(2);
  });

  it('境界で分けた複数バイト文字の後の Ctrl+C を 1 回だけ SIGINT に流し encoding を変えない', () => {
    const runtime = new FakeProcess();
    const sigintListener = vi.fn();
    runtime.on('SIGINT', sigintListener);

    install('run', runtime);
    const character = Buffer.from('書', 'utf8');
    runtime.stdin.emit('data', character.subarray(0, 1));
    runtime.stdin.emit('data', character.subarray(1));
    runtime.stdin.emit('data', Buffer.from('\u0003', 'utf-8'));

    expect(sigintListener).toHaveBeenCalledTimes(1);
    expect(runtime.stdin.setEncoding).not.toHaveBeenCalled();
  });

  it('run/watch 以外では何もしない', () => {
    const runtime = new FakeProcess();
    const sigintListener = vi.fn();
    runtime.on('SIGINT', sigintListener);

    install('list', runtime);

    expect(runtime.stdin.isRaw).toBe(false);
    runtime.stdin.emit('data', Buffer.from('\u0003', 'utf-8'));

    expect(sigintListener).not.toHaveBeenCalled();
  });

  it('終了時に自前で有効化した raw mode を戻す', () => {
    const runtime = new FakeProcess();

    install('run', runtime);
    expect(runtime.stdin.isRaw).toBe(true);

    runtime.emit('exit');

    expect(runtime.stdin.isRaw).toBe(false);
    expect(runtime.stdin.paused).toBe(true);
  });

  it('既に raw mode の場合は終了時に戻さない', () => {
    const runtime = new FakeProcess();
    runtime.stdin.isRaw = true;

    install('run', runtime);
    expect(runtime.stdin.isRaw).toBe(true);

    runtime.emit('exit');

    expect(runtime.stdin.isRaw).toBe(true);
  });

  it('TTY でない場合はリスナーを仕込まない', () => {
    const runtime = new FakeProcess();
    runtime.stdin.isTTY = false;
    const sigintListener = vi.fn();
    runtime.on('SIGINT', sigintListener);

    install('run', runtime);
    runtime.stdin.emit('data', Buffer.from('\u0003', 'utf-8'));

    expect(runtime.stdin.isRaw).toBe(false);
    expect(sigintListener).not.toHaveBeenCalled();
  });

  it('返された cleanup で data listener と raw mode を片付ける', () => {
    const runtime = new FakeProcess();
    const sigintListener = vi.fn();
    runtime.on('SIGINT', sigintListener);

    const cleanup = installImmediateSigintExit(
      'watch',
      runtime as unknown as Parameters<typeof installImmediateSigintExit>[1],
    );
    expect(runtime.stdin.isRaw).toBe(true);

    cleanup();
    runtime.stdin.emit('data', Buffer.from('\u0003', 'utf-8'));

    expect(sigintListener).not.toHaveBeenCalled();
    expect(runtime.stdin.isRaw).toBe(false);
    expect(runtime.stdin.paused).toBe(true);
  });

  it('run 中に共有 stdin が pause されても Ctrl+C 監視を維持する', () => {
    const runtime = new FakeProcess();
    const sigintListener = vi.fn();
    runtime.on('SIGINT', sigintListener);

    install('run', runtime);
    runtime.stdin.pause();
    runtime.stdin.emit('data', Buffer.from('\u0003', 'utf-8'));

    expect(runtime.stdin.paused).toBe(false);
    expect(sigintListener).toHaveBeenCalledTimes(1);
  });

  it('cleanup は複数回呼んでも安全', () => {
    const runtime = new FakeProcess();
    const cleanup = installImmediateSigintExit(
      'watch',
      runtime as unknown as Parameters<typeof installImmediateSigintExit>[1],
    );

    cleanup();
    cleanup();

    expect(runtime.stdin.isRaw).toBe(false);
    expect(runtime.stdin.paused).toBe(true);
  });
});
