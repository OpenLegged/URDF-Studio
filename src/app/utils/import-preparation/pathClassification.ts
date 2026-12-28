import {
  isVisibleLibraryAssetPath,
  ROBOT_IMPORT_AUXILIARY_TEXT_EXTENSIONS,
  ROBOT_INCLUDE_EXTENSION,
} from '@/shared/utils/robotFileSupport';
import type { RobotFile } from '@/types';

export function isImportableDefinitionPath(lowerPath: string): boolean {
  return (
    lowerPath.endsWith('.urdf') ||
    lowerPath.endsWith('.sdf') ||
    lowerPath.endsWith('.xml') ||
    lowerPath.endsWith('.mjcf') ||
    lowerPath.endsWith('.xacro')
  );
}

export function isAuxiliaryTextImportPath(lowerPath: string): boolean {
  return ROBOT_IMPORT_AUXILIARY_TEXT_EXTENSIONS.some((extension) => lowerPath.endsWith(extension));
}

export function shouldMirrorTextMeshAssetContent(lowerPath: string): boolean {
  return lowerPath.endsWith('.dae') || lowerPath.endsWith('.obj');
}

export function createVisibleImportedAssetFile(path: string): RobotFile | null {
  if (!isVisibleLibraryAssetPath(path)) {
    return null;
  }

  return {
    name: path,
    content: '',
    format: 'mesh',
  };
}

export function shouldLoadAuxiliaryImportText(
  path: string,
  robotFiles: readonly RobotFile[],
): boolean {
  const lowerPath = path.toLowerCase();
  if (lowerPath.endsWith(ROBOT_INCLUDE_EXTENSION)) {
    return robotFiles.some((file) => file.format === 'mjcf' || file.format === 'xacro');
  }
  return (
    lowerPath.endsWith('.srdf') ||
    robotFiles.some(
      (file) => file.format === 'sdf' || file.format === 'xacro' || file.format === 'usd',
    )
  );
}
