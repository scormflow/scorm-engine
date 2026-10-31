import type { AccessTier, Chapter, Lesson, Prisma, PrismaClient, Topic } from '@prisma/client';

export class TopicError extends Error {
  constructor(
    public readonly status: 400 | 404 | 409,
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'TopicError';
  }
}

export interface TopicDeps {
  prisma: PrismaClient;
}

export interface TopicView {
  id: string;
  slug: string;
  title: string;
  description: string | null;
  coverImageUrl: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface TopicTreeView extends TopicView {
  chapters: ChapterView[];
}

export interface ChapterView {
  id: string;
  topicId: string;
  title: string;
  description: string | null;
  position: number;
  lessons: LessonView[];
  createdAt: string;
  updatedAt: string;
}

export interface LessonView {
  id: string;
  chapterId: string;
  courseId: string;
  title: string;
  position: number;
  accessTier: 'free' | 'paid';
  estimatedMinutes: number | null;
  createdAt: string;
  updatedAt: string;
}

type Body = Record<string, unknown> | null | undefined;
type Tx = Prisma.TransactionClient;

export const SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const MAX_TITLE = 200;
const MAX_DESCRIPTION = 2000;
const MAX_SLUG = 80;

const CHAPTERS_INCLUDE = {
  chapters: { orderBy: { position: 'asc' }, include: { lessons: { orderBy: { position: 'asc' } } } },
} as const;

export function createTopicService(deps: TopicDeps) {
  const { prisma } = deps;

  async function loadTopic(tenantId: string, id: string): Promise<Topic> {
    const topic = await prisma.topic.findFirst({ where: { id, tenantId } });
    if (!topic) throw new TopicError(404, 'topic_not_found', 'Topic not found');
    return topic;
  }

  async function loadChapter(tenantId: string, id: string): Promise<Chapter> {
    const chapter = await prisma.chapter.findFirst({ where: { id, tenantId } });
    if (!chapter) throw new TopicError(404, 'chapter_not_found', 'Chapter not found');
    return chapter;
  }

  async function loadLesson(tenantId: string, id: string): Promise<Lesson> {
    const lesson = await prisma.lesson.findFirst({ where: { id, tenantId } });
    if (!lesson) throw new TopicError(404, 'lesson_not_found', 'Lesson not found');
    return lesson;
  }

  async function loadCourse(tenantId: string, id: string): Promise<{ id: string; title: string }> {
    const course = await prisma.course.findFirst({ where: { id, tenantId }, select: { id: true, title: true } });
    if (!course) throw new TopicError(404, 'course_not_found', 'Course not found');
    return course;
  }

  async function assertSlugFree(tenantId: string, slug: string, exceptId?: string): Promise<void> {
    const taken = await prisma.topic.findFirst({ where: { tenantId, slug }, select: { id: true } });
    if (taken && taken.id !== exceptId) {
      throw new TopicError(409, 'topic_slug_taken', `Another topic already uses the slug "${slug}"`);
    }
  }

  /** Move `id` (or nothing, to close a gap) to `position` among the chapters of `topicId`, renumbering them 0..n-1. */
  async function placeChapter(tx: Tx, topicId: string, id: string | null, position: number | undefined): Promise<void> {
    const siblings = await tx.chapter.findMany({
      where: { topicId },
      select: { id: true, position: true },
      orderBy: { position: 'asc' },
    });
    const ids = id ? placeAt(siblings.map((s) => s.id), id, position) : siblings.map((s) => s.id);
    for (const [index, chapterId] of ids.entries()) {
      if (siblings.find((s) => s.id === chapterId)?.position !== index) {
        await tx.chapter.update({ where: { id: chapterId }, data: { position: index } });
      }
    }
  }

  /** Move `id` (or nothing, to close a gap) to `position` among the lessons of `chapterId`. */
  async function placeLesson(tx: Tx, chapterId: string, id: string | null, position: number | undefined): Promise<void> {
    const siblings = await tx.lesson.findMany({
      where: { chapterId },
      select: { id: true, position: true },
      orderBy: { position: 'asc' },
    });
    const ids = id ? placeAt(siblings.map((s) => s.id), id, position) : siblings.map((s) => s.id);
    for (const [index, lessonId] of ids.entries()) {
      if (siblings.find((s) => s.id === lessonId)?.position !== index) {
        await tx.lesson.update({ where: { id: lessonId }, data: { position: index } });
      }
    }
  }

  async function treeView(tenantId: string, id: string): Promise<TopicTreeView> {
    const topic = await prisma.topic.findFirst({ where: { id, tenantId }, include: CHAPTERS_INCLUDE });
    if (!topic) throw new TopicError(404, 'topic_not_found', 'Topic not found');
    return { ...toTopicView(topic), chapters: topic.chapters.map(toChapterView) };
  }

  async function chapterView(id: string): Promise<ChapterView> {
    const chapter = await prisma.chapter.findUniqueOrThrow({
      where: { id },
      include: { lessons: { orderBy: { position: 'asc' } } },
    });
    return toChapterView(chapter);
  }

  return {
    async list(tenantId: string): Promise<{ data: TopicView[] }> {
      const topics = await prisma.topic.findMany({ where: { tenantId }, orderBy: { createdAt: 'desc' }, take: 100 });
      return { data: topics.map(toTopicView) };
    },

    get: treeView,

    async create(tenantId: string, body: Body): Promise<TopicTreeView> {
      const title = readTitle(body?.title);
      const slug = body?.slug === undefined ? slugify(title) : readSlug(body.slug);
      if (!slug) {
        throw new TopicError(400, 'invalid_request', 'slug is required when the title has no letters or digits');
      }
      await assertSlugFree(tenantId, slug);
      const topic = await prisma.topic.create({
        data: {
          tenantId,
          slug,
          title,
          description: readDescription(body?.description),
          coverImageUrl: readUrl(body?.coverImageUrl),
        },
      });
      return { ...toTopicView(topic), chapters: [] };
    },

    async update(tenantId: string, id: string, body: Body): Promise<TopicTreeView> {
      const topic = await loadTopic(tenantId, id);
      const data: Prisma.TopicUpdateInput = {};
      if (body?.title !== undefined) data.title = readTitle(body.title);
      if (body?.slug !== undefined) {
        data.slug = readSlug(body.slug);
        await assertSlugFree(tenantId, data.slug, topic.id);
      }
      if (body?.description !== undefined) data.description = readDescription(body.description);
      if (body?.coverImageUrl !== undefined) data.coverImageUrl = readUrl(body.coverImageUrl);
      await prisma.topic.update({ where: { id: topic.id }, data });
      return treeView(tenantId, topic.id);
    },

    async remove(tenantId: string, id: string): Promise<void> {
      const topic = await loadTopic(tenantId, id);
      await prisma.topic.delete({ where: { id: topic.id } });
    },

    async createChapter(tenantId: string, topicId: string, body: Body): Promise<ChapterView> {
      const topic = await loadTopic(tenantId, topicId);
      const title = readTitle(body?.title);
      const description = readDescription(body?.description);
      const position = readPosition(body?.position);
      const chapter = await prisma.$transaction(async (tx) => {
        const count = await tx.chapter.count({ where: { topicId: topic.id } });
        const created = await tx.chapter.create({
          data: { tenantId, topicId: topic.id, title, description, position: count },
        });
        if (position !== undefined) await placeChapter(tx, topic.id, created.id, position);
        return created;
      });
      return chapterView(chapter.id);
    },

    async updateChapter(tenantId: string, id: string, body: Body): Promise<ChapterView> {
      const chapter = await loadChapter(tenantId, id);
      const data: Prisma.ChapterUpdateInput = {};
      if (body?.title !== undefined) data.title = readTitle(body.title);
      if (body?.description !== undefined) data.description = readDescription(body.description);
      const position = readPosition(body?.position);
      await prisma.$transaction(async (tx) => {
        await tx.chapter.update({ where: { id: chapter.id }, data });
        if (position !== undefined) await placeChapter(tx, chapter.topicId, chapter.id, position);
      });
      return chapterView(chapter.id);
    },

    async removeChapter(tenantId: string, id: string): Promise<void> {
      const chapter = await loadChapter(tenantId, id);
      await prisma.$transaction(async (tx) => {
        await tx.chapter.delete({ where: { id: chapter.id } });
        await placeChapter(tx, chapter.topicId, null, undefined);
      });
    },

    async createLesson(tenantId: string, chapterId: string, body: Body): Promise<LessonView> {
      const chapter = await loadChapter(tenantId, chapterId);
      const course = await loadCourse(tenantId, readId(body?.courseId, 'courseId'));
      const title = body?.title === undefined ? course.title.slice(0, MAX_TITLE) : readTitle(body.title);
      const requestedTier = body?.accessTier === undefined ? undefined : readTier(body.accessTier);
      const estimatedMinutes = readMinutes(body?.estimatedMinutes);
      const position = readPosition(body?.position);

      const lesson = await prisma.$transaction(async (tx) => {
        const count = await tx.lesson.count({ where: { chapterId: chapter.id } });
        const index = position === undefined ? count : Math.min(position, count);
        // Demo rule: only the first lesson of the first chapter is free unless the caller says otherwise.
        const accessTier = requestedTier ?? (chapter.position === 0 && index === 0 ? 'FREE' : 'PAID');
        const created = await tx.lesson.create({
          data: { tenantId, chapterId: chapter.id, courseId: course.id, title, position: count, accessTier, estimatedMinutes },
        });
        if (index !== count) await placeLesson(tx, chapter.id, created.id, index);
        return created;
      });
      return toLessonView(await prisma.lesson.findUniqueOrThrow({ where: { id: lesson.id } }));
    },

    async updateLesson(tenantId: string, id: string, body: Body): Promise<LessonView> {
      const lesson = await loadLesson(tenantId, id);
      const data: Prisma.LessonUncheckedUpdateInput = {};
      if (body?.title !== undefined) data.title = readTitle(body.title);
      if (body?.accessTier !== undefined) data.accessTier = readTier(body.accessTier);
      if (body?.estimatedMinutes !== undefined) data.estimatedMinutes = readMinutes(body.estimatedMinutes);
      if (body?.courseId !== undefined) data.courseId = (await loadCourse(tenantId, readId(body.courseId, 'courseId'))).id;
      const target =
        body?.chapterId === undefined ? null : await loadChapter(tenantId, readId(body.chapterId, 'chapterId'));
      const position = readPosition(body?.position);

      await prisma.$transaction(async (tx) => {
        if (target && target.id !== lesson.chapterId) {
          const count = await tx.lesson.count({ where: { chapterId: target.id } });
          await tx.lesson.update({ where: { id: lesson.id }, data: { ...data, chapterId: target.id, position: count } });
          await placeLesson(tx, lesson.chapterId, null, undefined);
          if (position !== undefined) await placeLesson(tx, target.id, lesson.id, position);
          return;
        }
        await tx.lesson.update({ where: { id: lesson.id }, data });
        if (position !== undefined) await placeLesson(tx, lesson.chapterId, lesson.id, position);
      });
      return toLessonView(await prisma.lesson.findUniqueOrThrow({ where: { id: lesson.id } }));
    },

    async removeLesson(tenantId: string, id: string): Promise<void> {
      const lesson = await loadLesson(tenantId, id);
      await prisma.$transaction(async (tx) => {
        await tx.lesson.delete({ where: { id: lesson.id } });
        await placeLesson(tx, lesson.chapterId, null, undefined);
      });
    },
  };
}

export type TopicService = ReturnType<typeof createTopicService>;

/** `ids` with `id` moved to `position` (clamped; appended when omitted). */
export function placeAt(ids: string[], id: string, position: number | undefined): string[] {
  const rest = ids.filter((other) => other !== id);
  const at = position === undefined ? rest.length : Math.min(position, rest.length);
  rest.splice(at, 0, id);
  return rest;
}

/** Lowercase kebab-case handle from a title, e.g. `Fire Safety 101` → `fire-safety-101`. */
export function slugify(title: string): string {
  return title
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, MAX_SLUG)
    .replace(/-+$/, '');
}

function readTitle(value: unknown): string {
  const title = typeof value === 'string' ? value.trim() : '';
  if (!title || title.length > MAX_TITLE) {
    throw new TopicError(400, 'invalid_request', `title must be 1–${MAX_TITLE} characters`);
  }
  return title;
}

function readSlug(value: unknown): string {
  if (typeof value !== 'string' || value.length > MAX_SLUG || !SLUG_PATTERN.test(value)) {
    throw new TopicError(
      400,
      'invalid_request',
      `slug must be at most ${MAX_SLUG} lowercase letters, digits and single dashes`,
    );
  }
  return value;
}

function readDescription(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string' || value.length > MAX_DESCRIPTION) {
    throw new TopicError(400, 'invalid_request', `description must be a string of at most ${MAX_DESCRIPTION} characters`);
  }
  return value;
}

function readUrl(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  let url: URL | null = null;
  try {
    url = typeof value === 'string' ? new URL(value) : null;
  } catch {
    url = null;
  }
  if (!url || (url.protocol !== 'https:' && url.protocol !== 'http:')) {
    throw new TopicError(400, 'invalid_request', 'coverImageUrl must be an http(s) URL');
  }
  return url.toString();
}

function readPosition(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw new TopicError(400, 'invalid_request', 'position must be a non-negative integer');
  }
  return value;
}

function readTier(value: unknown): AccessTier {
  if (value === 'free') return 'FREE';
  if (value === 'paid') return 'PAID';
  throw new TopicError(400, 'invalid_request', 'accessTier must be "free" or "paid"');
}

function readMinutes(value: unknown): number | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
    throw new TopicError(400, 'invalid_request', 'estimatedMinutes must be a positive integer or null');
  }
  return value;
}

function readId(value: unknown, field: string): string {
  if (typeof value !== 'string' || value === '') {
    throw new TopicError(400, 'invalid_request', `${field} is required`);
  }
  return value;
}

function toTopicView(topic: Topic): TopicView {
  return {
    id: topic.id,
    slug: topic.slug,
    title: topic.title,
    description: topic.description,
    coverImageUrl: topic.coverImageUrl,
    createdAt: topic.createdAt.toISOString(),
    updatedAt: topic.updatedAt.toISOString(),
  };
}

function toChapterView(chapter: Chapter & { lessons: Lesson[] }): ChapterView {
  return {
    id: chapter.id,
    topicId: chapter.topicId,
    title: chapter.title,
    description: chapter.description,
    position: chapter.position,
    lessons: chapter.lessons.map(toLessonView),
    createdAt: chapter.createdAt.toISOString(),
    updatedAt: chapter.updatedAt.toISOString(),
  };
}

function toLessonView(lesson: Lesson): LessonView {
  return {
    id: lesson.id,
    chapterId: lesson.chapterId,
    courseId: lesson.courseId,
    title: lesson.title,
    position: lesson.position,
    accessTier: lesson.accessTier === 'FREE' ? 'free' : 'paid',
    estimatedMinutes: lesson.estimatedMinutes,
    createdAt: lesson.createdAt.toISOString(),
    updatedAt: lesson.updatedAt.toISOString(),
  };
}
