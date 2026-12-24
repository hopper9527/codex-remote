import { UiTheme } from '../presentation/UiTheme';

@Component
export struct MessageImage {
  @Prop @Watch('reset') imageId: string = '';
  @Prop label: string = '截图';
  load: (force: boolean) => Promise<string> = async (_force: boolean): Promise<string> => '';
  onOpen: (source: string, label: string) => void = (_source: string, _label: string): void => {};
  @State private source: string = '';
  @State private loading: boolean = false;
  @State private error: string = '';
  private generation: number = 0;
  private visible: boolean = false;

  aboutToDisappear(): void { this.visible = false; this.reset(); }
  private reset(): void {
    this.generation++; this.source = ''; this.loading = false; this.error = '';
    if (this.visible) this.fetchImage(false);
  }
  private async fetchImage(force: boolean): Promise<void> {
    if (!this.visible || this.loading || (this.source.length > 0 && !force)) return;
    const generation = ++this.generation;
    this.loading = true; this.error = '';
    try {
      const source = await this.load(force);
      if (generation === this.generation && this.visible) this.source = source;
    } catch (error) {
      if (generation === this.generation && this.visible) this.error = (error as Error).message || '图片加载失败，请重试。';
    } finally { if (generation === this.generation) this.loading = false; }
  }
  build() {
    Column({ space: 8 }) {
      if (this.source.length > 0) {
        Image(this.source).width('100%').height(180).objectFit(ImageFit.Contain)
          .onClick(() => this.onOpen(this.source, this.label))
          .onError(() => { this.source = ''; this.error = '图片无法显示，请重试或在电脑重新发送。'; })
        Button('查看大图', { type: ButtonType.Normal }).height(44).fontSize(13)
          .backgroundColor(UiTheme.soft).fontColor(UiTheme.ink).onClick(() => this.onOpen(this.source, this.label))
      } else if (this.loading) {
        Row({ space: 8 }) {
          LoadingProgress().width(20).height(20).color(UiTheme.accent)
          Text('正在加载图片…').fontSize(13).fontColor(UiTheme.secondary)
        }.height(100)
      } else {
        Text(this.error || this.label).fontSize(13).fontColor(UiTheme.secondary).width('100%')
        Button(this.error ? '重试图片' : '加载图片', { type: ButtonType.Normal }).height(44).fontSize(13)
          .backgroundColor(UiTheme.soft).fontColor(UiTheme.ink).onClick(() => this.fetchImage(true))
      }
    }.padding(12).width('100%').borderRadius(12).backgroundColor(UiTheme.soft)
      .onVisibleAreaChange([0], (visible: boolean) => {
        this.visible = visible;
        if (visible) { if (!this.error) this.fetchImage(false); }
        else { this.generation++; this.loading = false; this.source = ''; }
      })
  }
}
