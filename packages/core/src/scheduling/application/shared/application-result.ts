export type ApplicationErrorCategory =
  | 'VALIDATION'
  | 'AUTHENTICATION'
  | 'AUTHORIZATION'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'UNPROCESSABLE'
  | 'RECONCILIATION_REQUIRED'
  | 'INFRASTRUCTURE';

export interface ApplicationErrorDetails {
  readonly code: string;
  readonly message: string;
  readonly category: ApplicationErrorCategory;
  readonly metadata?: Readonly<Record<string, string | number | boolean>>;
  readonly cause?: unknown;
}

/**
 * Functional Result container for explicit application layer responses.
 * Encapsulates success (value) and failure (error) branches without throwing exceptions for expected business errors.
 */
export class ApplicationResult<T, E = string> {
  public readonly isSuccess: boolean;
  public readonly isFailure: boolean;
  private readonly _value?: T;
  private readonly _error?: E;
  private readonly _errorDetails?: ApplicationErrorDetails;

  private constructor(
    isSuccess: boolean,
    value?: T,
    error?: E,
    errorDetails?: ApplicationErrorDetails,
  ) {
    this.isSuccess = isSuccess;
    this.isFailure = !isSuccess;
    this._value = value;
    this._error = error;
    this._errorDetails = errorDetails;
    Object.freeze(this);
  }

  /**
   * Factory method constructing a successful ApplicationResult carrying a payload value.
   *
   * @param value Success result payload
   */
  public static ok<T, E = string>(value: T): ApplicationResult<T, E> {
    return new ApplicationResult<T, E>(true, value, undefined, undefined);
  }

  /**
   * Factory method constructing a failed ApplicationResult carrying an error payload.
   *
   * @param error Error description or failure object
   * @param errorDetails Optional structured, transport-agnostic error metadata
   */
  public static fail<T, E = string>(
    error: E,
    errorDetails?: ApplicationErrorDetails,
  ): ApplicationResult<T, E> {
    return new ApplicationResult<T, E>(false, undefined, error, errorDetails);
  }

  /**
   * Retrieves the success payload. Throws if accessed on a failed result.
   */
  public getValue(): T {
    if (!this.isSuccess || this._value === undefined) {
      throw new Error('Cannot retrieve value from a failed ApplicationResult.');
    }
    return this._value;
  }

  /**
   * Retrieves the error payload. Throws if accessed on a successful result.
   */
  public getError(): E {
    if (this.isSuccess || this._error === undefined) {
      throw new Error('Cannot retrieve error from a successful ApplicationResult.');
    }
    return this._error;
  }

  /**
   * Retrieves optional structured error details when provided on a failed result.
   */
  public getErrorDetails(): ApplicationErrorDetails | undefined {
    if (this.isSuccess) {
      throw new Error('Cannot retrieve error details from a successful ApplicationResult.');
    }
    return this._errorDetails;
  }
}
