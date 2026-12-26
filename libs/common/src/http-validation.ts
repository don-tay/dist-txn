import {
  BadRequestException,
  type PipeTransform,
  ValidationPipe,
} from '@nestjs/common';

const MAX_BODY_DEPTH = 32;

// Nest walks every property recursively before running DTO validators.
const bodyDepth = {
  transform(value: unknown, { type }) {
    if (type !== 'body' || value === null || typeof value !== 'object')
      return value;

    const pending = [{ container: value, depth: 1 }];
    while (pending.length) {
      const current = pending.pop();
      if (!current) break;
      const children: unknown[] = Object.values(current.container);
      for (const child of children) {
        if (child === null || typeof child !== 'object') continue;
        if (current.depth === MAX_BODY_DEPTH) {
          throw new BadRequestException(
            `Request body exceeds ${String(MAX_BODY_DEPTH)} levels of nesting`,
          );
        }
        pending.push({ container: child, depth: current.depth + 1 });
      }
    }
    return value;
  },
} satisfies PipeTransform;

export function httpValidationPipes() {
  return [
    bodyDepth,
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
    }),
  ] as const;
}
