/** Shared types for the full task page (Linear-style). */

export interface TaskAssignee {
  userId: string;
  name: string;
  email?: string;
  avatar?: string | null;
  actorType?: string;
}

export interface TaskLabel {
  id: string;
  name: string;
  color: string;
}

export interface TaskComment {
  id: string;
  authorId?: string | null;
  authorName?: string | null;
  body: unknown;
  createdAt: string;
  /** Set once the comment has been rewritten – null while it is untouched. */
  editedAt?: string | null;
  /** The client a person's own agent wrote through ("Codex"). */
  via?: string | null;
  /** Emoji → ids of the users who reacted with it. */
  reactions?: Record<string, string[]>;
}

/** The open question a task waits on ("waiting on"), as GET /tasks/:id returns it. */
export interface TaskOpenQuestion {
  id: string;
  question: string;
  askedAt: string;
  addressee: { id: string; name: string };
  askedBy: { id: string; name: string; actorType: string };
  canMarkAnswered: boolean;
  canWithdraw: boolean;
}

export interface TaskDetail {
  id: string;
  projectId: string;
  number: number;
  title: string;
  description: unknown | null;
  statusId: string;
  typeId: string | null;
  priority: string;
  parentId: string | null;
  milestoneId: string | null;
  dueDate: string | null;
  startDate: string | null;
  estimate: string | number | null;
  cycleId: string | null;
  /** Who set the task – the person to ask what it is for. */
  reporterId?: string | null;
  version: number;
  ref?: string;
  createdAt: string;
  updatedAt: string;
  assignees: TaskAssignee[];
  labels: TaskLabel[];
  comments: TaskComment[];
  gitLinks?: TaskGitLink[];
  customFields?: Record<string, unknown>;
  openQuestion?: TaskOpenQuestion | null;
}

export interface TaskGitLink {
  id: string;
  type: string; // branch | commit | pr | mr
  externalRef: string;
  title?: string | null;
  url?: string | null;
  state?: string | null; // open | merged | closed
}

export interface TaskStatus {
  id: string;
  name: string;
  category: string;
  color: string;
  position: number;
  isDefault?: boolean;
}

export interface UserLite {
  id: string;
  name: string;
  avatar?: string | null;
  /** false = deactivated account; renderers keep it, pickers filter it. */
  isActive?: boolean;
  /** `agent` marks an AI agent employee – avatars carry a badge. */
  actorType?: string;
  /** For agents: `managed` – ordi runs it; `external` – it connects from outside and has no runs. */
  agentKind?: 'managed' | 'external' | 'personal' | null;
  /** A person's own agent: whose it is. */
  ownerUserId?: string | null;
}

export interface SubtaskRow {
  id: string;
  title: string;
  parentId: string | null;
  statusId: string;
  priority?: string;
  number?: number;
  version: number;
}

export interface AuditEntry {
  id: string;
  action: string;
  actorId?: string | null;
  actorType?: string;
  /** The client the actor worked through: "ordi assistant". */
  via?: string | null;
  createdAt: string;
}

/** Fields PATCHable on /tasks/:id (version is appended by the mutation). */
export interface TaskPatch {
  title?: string;
  description?: unknown;
  statusId?: string;
  priority?: string;
  dueDate?: string | null;
  startDate?: string | null;
  estimate?: number | null;
  /** Changes, not the whole list: this page may not have seen the latest one. */
  addAssigneeIds?: string[];
  removeAssigneeIds?: string[];
  addLabelIds?: string[];
  removeLabelIds?: string[];
  parentId?: string | null;
  milestoneId?: string | null;
  cycleId?: string | null;
  reporterId?: string | null;
  customFields?: Record<string, unknown>;
}

/** One assignee ticked or unticked in the panel. */
export const assigneeChange = (id: string, on: boolean): TaskPatch => (on ? { addAssigneeIds: [id] } : { removeAssigneeIds: [id] });

/** One label ticked or unticked in the panel. */
export const labelChange = (id: string, on: boolean): TaskPatch => (on ? { addLabelIds: [id] } : { removeLabelIds: [id] });

/** A project milestone as the task sidebar needs it. */
export interface MilestoneLite {
  id: string;
  name: string;
  done: boolean;
  targetDate?: string | null;
}
