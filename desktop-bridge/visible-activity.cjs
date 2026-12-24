'use strict';
// Explicit desktop display fields only. Never serialize a tool's arguments,
// arbitrary result objects, reasoning, instructions or permissions.
const MAX_TEXT = 16000;
function clip(value, max = MAX_TEXT) {
  if (typeof value !== 'string') return '';
  return value.length > max ? value.slice(0,max) + '\n[…内容过长，请在电脑查看完整记录]' : value;
}
function code(value) { return value ? '\n\n```\n' + value.replace(/```/g,'` ` `') + '\n```' : ''; }
function projectActivity(item, timestamp = null) {
  if (!item || typeof item.id !== 'string' || typeof item.type !== 'string') return null;
  const type = item.type?.[0]?.toLowerCase() + item.type?.slice(1);
  const status = ({inProgress:'进行中',in_progress:'进行中',completed:'已完成',failed:'失败',declined:'已拒绝',interrupted:'已停止'})[item.status] || '状态未提供';
  let text = ''; let phase = 'activity';
  if (type === 'commandExecution') {
    const command = Array.isArray(item.command) ? item.command.join(' ') : item.command;
    const exit = item.exitCode ?? item.exit_code;
    text = `运行命令 · ${status}` + (typeof exit === 'number' ? ` · 退出码 ${exit}` : '') + code(clip(command,4000)) + code(clip(item.aggregatedOutput ?? item.aggregated_output,11000));
  } else if (type === 'fileChange') {
    const changes = Array.isArray(item.changes) ? item.changes : Object.entries(item.changes || {}).filter(([, change]) => change && typeof change === 'object').map(([path, change])=>({path,kind:{type:change.type},diff:change.diff ?? change.unified_diff ?? change.content}));
    text = `文件变更 · ${status}`;
    let remaining = 14000;
    for (const change of changes.filter(c => c && typeof c.path === 'string').slice(0,30)) {
      const section = '\n\n' + clip(change.path,1000) + code(clip(change.diff,remaining));
      text += section;remaining -= section.length;
      if (remaining <= 0) break;
    }
    if (changes.length > 30) text += '\n[…更多文件请在电脑查看]';
  } else if (type === 'plan') {
    text = clip(item.text);phase='plan';
  } else if (['mcpToolCall','dynamicToolCall'].includes(type)) {
    const name = [item.server ?? item.namespace,item.tool].filter(v=>typeof v==='string').join('.');
    text = `使用工具 · ${clip(name,300)} · ${status}`;
    // Result JSON may contain authentication data. A tool's rich output needs
    // its own typed adapter; make that current limitation visible.
    if (item.result != null || item.contentItems?.length) text += '\n工具的详细结果目前请在电脑查看。';
  } else if (type === 'error' && typeof item.message === 'string') {
    text = '执行出错\n' + clip(item.message);
  }
  return text ? {id:item.id,role:'assistant',text:clip(text),phase,timestamp} : null;
}
module.exports={projectActivity};
