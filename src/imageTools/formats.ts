/** @file Image output capabilities and validation for explicitly requested formats, shared by the host and bridge. */
import { ImageError, type ImageAnimationOptions, type ImageFormatCapabilities, type ImageOutputFormat } from './types';
import { imageAnimationOptions } from './animation';

export const IMAGE_FORMATS_ENV = 'LLS_IMAGE_OUTPUT_FORMATS';
const capabilityKeys = { png: 'supportsPng', jpg: 'supportsJpg', gif: 'supportsGif', svg: 'supportsSvg' } as const;

/** List enabled formats deterministically, retaining boolean GIF capability compatibility for legacy callers. */
export function enabledImageFormats(capabilities: ImageFormatCapabilities | boolean): ImageOutputFormat[] {
    const flags = typeof capabilities === 'boolean'
        ? { supportsPng: true, supportsJpg: false, supportsGif: capabilities, supportsSvg: false } : capabilities;
    return (Object.keys(capabilityKeys) as ImageOutputFormat[]).filter(format => flags[capabilityKeys[format]]);
}

/** Parse only public capability tokens from MCP environment, failing closed to PNG on malformed input. */
export function imageFormatsFromEnvironment(env: NodeJS.ProcessEnv): ImageFormatCapabilities {
    const value = env[IMAGE_FORMATS_ENV];
    const formats = value === undefined ? ['png', ...(env.LLS_IMAGE_SUPPORTS_GIF === '1' ? ['gif'] : [])] : value.split(',');
    const valid = formats.length > 0 && formats.every(format => Object.prototype.hasOwnProperty.call(capabilityKeys, format));
    const enabled = valid ? formats : ['png'];
    return { supportsPng: enabled.includes('png'), supportsJpg: enabled.includes('jpg'), supportsGif: enabled.includes('gif'), supportsSvg: enabled.includes('svg') };
}

/**
 * Validate the requested format before billing. Ignore stray frame fields unless GIF was explicitly requested.
 * @param input Untrusted model arguments or an immutable accepted submission.
 * @param size Explicit image dimensions; GIF adds its existing alignment and frame checks.
 * @param capabilities Current settings or frozen execution capabilities.
 * @returns No format if omitted, or a validated explicit format with frame settings only for GIF.
 */
export function imageOutputOptions(input: ImageAnimationOptions | Record<string, unknown>, size: string, capabilities: ImageFormatCapabilities): ImageAnimationOptions {
    const format = input.output_format;
    if (format === undefined) return {};
    if (typeof format !== 'string' || !Object.prototype.hasOwnProperty.call(capabilityKeys, format)) throw new ImageError('IMAGE_ARGUMENT_INVALID');
    if (!enabledImageFormats(capabilities).includes(format as ImageOutputFormat)) {
        throw new ImageError(format === 'gif' ? 'IMAGE_GIF_UNSUPPORTED' : 'IMAGE_FORMAT_DISABLED');
    }
    if (format === 'gif') return imageAnimationOptions(input, size, true);
    return { output_format: format as ImageOutputFormat };
}

/** Preserve old no-format records while validating explicitly saved static/GIF metadata independent of current toggles. */
export function restoredImageOutputOptions(input: ImageAnimationOptions, size: string): ImageAnimationOptions {
    if (input.output_format === undefined) return {};
    return imageOutputOptions(input, size, { supportsPng: true, supportsJpg: true, supportsGif: true, supportsSvg: true });
}
