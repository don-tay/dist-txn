import { applyDecorators } from '@nestjs/common';
import { InvalidValueError } from '@app/common';
import { Transform } from 'class-transformer';
import { ValidateBy } from 'class-validator';

type ParseResult = { value: unknown } | { error: string };

/**
 * Parses a required request field into a value object. The parser is the only
 * rule: validation runs after the transform and accepts exactly what the parser
 * returns, so `parse` must return its own output unchanged.
 */
export function ParseWith(
  parse: (value: unknown) => unknown,
): PropertyDecorator {
  const tryParse = (value: unknown): ParseResult => {
    try {
      return { value: parse(value) };
    } catch (error) {
      if (!(error instanceof InvalidValueError)) throw error;
      return { error: error.message };
    }
  };
  return applyDecorators(
    // Throwing here would skip validation and return a 500, so leave bad input
    // for the check below to reject.
    Transform(
      ({ value }: { value: unknown }) => {
        const result = tryParse(value);
        return 'value' in result ? result.value : value;
      },
      { toClassOnly: true },
    ),
    ValidateBy({
      name: 'parseWith',
      validator: {
        validate: (value: unknown) => {
          const result = tryParse(value);
          return 'value' in result && result.value === value;
        },
        defaultMessage: (args) => {
          const result = tryParse(args?.value);
          return `$property: ${'error' in result ? result.error : 'Invalid value'}`;
        },
      },
    }),
  );
}
