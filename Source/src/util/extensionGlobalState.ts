// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT
export interface ExtensionGlobalState {
  isDisposing: boolean;
}

const extensionGobalState: ExtensionGlobalState = {
  isDisposing: false,
};

export const isExtensionDisposing = () => {
  return extensionGobalState.isDisposing;
};

export const setExtensionDisposing = (value: boolean) => {
  extensionGobalState.isDisposing = value;
};
