import { ProjectDirectory, ThreadSummary } from '../model/Types';

export class ProjectListItem {
  id: string = '';
  cwd: string = '';
  name: string = '';
  threadCount: number = 0;
}

// Project membership is desktop metadata. An ordinary conversation can use
// the same directory as a project without belonging to it.
export function projectThreads(threads: ThreadSummary[], projectId: string = '', query: string = ''): ThreadSummary[] {
  const search = query.trim().toLowerCase();
  return threads.filter((thread: ThreadSummary) => {
    if (projectId.length > 0 && thread.projectId !== projectId) return false;
    return search.length === 0 || (thread.title + ' ' + thread.project + ' ' + thread.cwd).toLowerCase().includes(search);
  });
}

export function projectItems(projects: ProjectDirectory[], threads: ThreadSummary[], query: string = ''): ProjectListItem[] {
  const search = query.trim().toLowerCase();
  const result: ProjectListItem[] = [];
  const known = new Set<string>();
  projects.forEach((project: ProjectDirectory) => {
    if (project.id.length === 0 || known.has(project.id)) return;
    known.add(project.id);
    if (search.length > 0 && !(project.name + ' ' + project.cwd).toLowerCase().includes(search)) return;
    const item = new ProjectListItem();
    item.id = project.id; item.cwd = project.cwd; item.name = project.name || project.cwd;
    item.threadCount = threads.filter((thread: ThreadSummary) => thread.projectId === project.id).length;
    result.push(item);
  });
  return result;
}

export class NewThreadTarget {
  allowed: boolean = false;
  projectId: string = '';
  cwd: string = '';
}

export function newThreadTarget(projects: ProjectDirectory[], projectId: string = '', cwd: string = ''): NewThreadTarget {
  const result = new NewThreadTarget();
  if (projectId.length === 0) { result.allowed = true; return result; }
  const project = projects.find((item: ProjectDirectory) => item.id === projectId);
  if (!project) return result;
  const selected = cwd || project.cwd;
  if (selected !== project.cwd && !project.rootPaths.includes(selected)) return result;
  if (!selected.startsWith('/') || selected.length > 4096 || /[\u0000-\u001f\u007f]/.test(selected)) return result;
  result.allowed = true; result.projectId = project.id; result.cwd = selected;
  return result;
}
