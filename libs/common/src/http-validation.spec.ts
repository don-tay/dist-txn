import { BadRequestException } from '@nestjs/common';
import { httpValidationPipes } from './http-validation';

describe('HTTP body depth', () => {
  const [pipe] = httpValidationPipes();

  it('counts mixed containers on each branch, including empty ones', () => {
    let branch: object = {};
    for (let level = 2; level <= 31; level++) {
      branch = level % 2 ? [branch] : { child: branch };
    }
    const body = [branch, null, 1, branch];
    expect(pipe.transform(body, { type: 'body' })).toBe(body);
    const deeper = { body, sibling: [] };
    expect(() => pipe.transform(deeper, { type: 'body' })).toThrow(
      BadRequestException,
    );
    expect(pipe.transform(deeper, { type: 'query' })).toBe(deeper);
  });
});
