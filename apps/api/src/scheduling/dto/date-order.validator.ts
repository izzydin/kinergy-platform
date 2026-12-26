import { registerDecorator, ValidationArguments, ValidationOptions } from 'class-validator';

export function isIsoDateStrictlyAfter(later: unknown, earlier: unknown): boolean {
  if (typeof later !== 'string' || typeof earlier !== 'string') {
    return true;
  }
  const laterMs = Date.parse(later);
  const earlierMs = Date.parse(earlier);
  if (Number.isNaN(laterMs) || Number.isNaN(earlierMs)) {
    return true;
  }
  return laterMs > earlierMs;
}

export function IsDateAfter(targetProperty: string, validationOptions?: ValidationOptions) {
  return function (object: object, propertyName: string) {
    registerDecorator({
      name: 'isDateAfter',
      target: object.constructor,
      propertyName,
      constraints: [targetProperty],
      options: validationOptions,
      validator: {
        validate(value: unknown, args: ValidationArguments) {
          if (value === undefined || value === null) {
            return true;
          }
          const [relatedPropertyName] = args.constraints as [string];
          const relatedValue = (args.object as Record<string, unknown>)[relatedPropertyName];
          if (relatedValue === undefined || relatedValue === null) {
            return true;
          }
          return isIsoDateStrictlyAfter(value, relatedValue);
        },
        defaultMessage(args: ValidationArguments) {
          const [relatedPropertyName] = args.constraints as [string];
          return `${args.property} must be strictly after ${relatedPropertyName}.`;
        },
      },
    });
  };
}
