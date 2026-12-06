import { createRequire } from 'node:module';
import { ProtocolError } from '@personal-agent/protocol';

const require = createRequire(import.meta.url);

function api() {
  const koffi = require('koffi') as typeof import('koffi');
  const kernel = koffi.load('kernel32.dll');
  const handle = 'void*';
  const basic = koffi.struct({
    perProcessTime: 'int64_t', perJobTime: 'int64_t', flags: 'uint32_t', minimumWorkingSet: 'size_t',
    maximumWorkingSet: 'size_t', activeProcessLimit: 'uint32_t', affinity: 'uintptr_t',
    priorityClass: 'uint32_t', schedulingClass: 'uint32_t',
  });
  const io = koffi.array('uint64_t', 6);
  const extended = koffi.struct({
    basic, io, processMemory: 'size_t', jobMemory: 'size_t', peakProcessMemory: 'size_t', peakJobMemory: 'size_t',
  });
  const cpu = koffi.struct({ flags: 'uint32_t', rate: 'uint32_t' });
  return {
    create: kernel.func('CreateJobObjectW', handle, [handle, handle]),
    close: kernel.func('CloseHandle', 'int32_t', [handle]),
    extended: (job: unknown, memory: number) => kernel.func('SetInformationJobObject', 'int32_t', [
      handle, 'int32_t', koffi.pointer(extended), 'uint32_t',
    ])(job, 9, { basic: { flags: 0x2000 | 0x200 | 0x8, activeProcessLimit: 4 }, jobMemory: memory }, koffi.sizeof(extended)),
    cpu: (job: unknown, percent: number) => kernel.func('SetInformationJobObject', 'int32_t', [
      handle, 'int32_t', koffi.pointer(cpu), 'uint32_t',
    ])(job, 15, { flags: 0x1 | 0x4, rate: percent * 100 }, koffi.sizeof(cpu)),
    open: kernel.func('OpenProcess', handle, ['uint32_t', 'int32_t', 'uint32_t']),
    assign: kernel.func('AssignProcessToJobObject', 'int32_t', [handle, handle]),
    error: kernel.func('GetLastError', 'uint32_t', []),
  };
}

let native: ReturnType<typeof api> | undefined;

export function createProcessJob(pid: number, memoryMiB: number, cpuPercent: number): { close: () => void } {
  if (process.platform !== 'win32') throw new ProtocolError('UNAVAILABLE', 'No verified local process quota backend on this platform');
  native ??= api();
  const { create, close, extended, cpu, open, assign, error } = native;
  const job = create(null, null);
  const fail = (stage: string) => new ProtocolError('UNAVAILABLE', `Windows Job Object ${stage} failed (${error()})`);
  if (!job) throw fail('creation');
  try {
    if (!extended(job, memoryMiB * 1024 * 1024)) throw fail('memory and process limits');
    if (!cpu(job, cpuPercent)) throw fail('CPU quota');
    const child = open(0x0100 | 0x0001, 0, pid);
    if (!child) throw fail('child access');
    try {
      if (!assign(job, child)) throw fail('process admission');
    } finally {
      close(child);
    }
  } catch (failure) {
    close(job);
    throw failure;
  }
  let active = true;
  return { close: () => {
    if (active) close(job);
    active = false;
  } };
}
