import { ui } from './i18n'

export function sampleReason(reason: string) {
  const reasons: Record<string, string> = {
    short: '不足 2 秒',
    silence: '有效语音不足',
    noise: '噪声过大或录音失真',
    missing: '录音文件不存在',
    unreadable: '无法读取录音',
    overlap: '疑似重叠发言',
    none: '没有声纹样本',
    limit: '超过服务人数上限',
  }
  return ui(reasons[reason] ?? '样本不可用')
}

export function sampleStatus(reason: string, hasClean: boolean) {
  if (reason === 'overlap') return hasClean ? ui('疑似重叠发言，降低权重') : ui('疑似重叠发言，保留使用')
  return ui('已过滤 · {0}', sampleReason(reason))
}
