export type BunFile = BodyInit & {
  readonly size: number;
  exists(): Promise<boolean>;
  arrayBuffer(): Promise<ArrayBuffer>;
  text(): Promise<string>;
};

type BunWriteData =
  Blob | string | ArrayBufferLike | ArrayBufferView<ArrayBufferLike>;

export interface BunRuntime {
  file(path: string): BunFile;
  write(path: string, data: BunWriteData): Promise<number>;
}
