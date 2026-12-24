using System;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Windows.Forms;

[assembly: System.Reflection.AssemblyTitle("Codex 远程")]
[assembly: System.Reflection.AssemblyVersion("0.6.0.0")]
[assembly: System.Reflection.AssemblyProduct("Codex 远程")]

static class Program {
    // Child processes belong to the launcher and exit even if its window crashes.
    [StructLayout(LayoutKind.Sequential)] struct Limits {
        public long user,job; public uint flags;
        public UIntPtr min,max; public uint processes; public UIntPtr affinity;
        public uint priority,scheduling;
        public ulong reads,writes,others,readBytes,writeBytes,otherBytes;
        public UIntPtr processMemory,jobMemory,peakProcess,peakJob;
    }
    [DllImport("kernel32.dll")] static extern IntPtr CreateJobObject(IntPtr attrs,string name);
    [DllImport("kernel32.dll")] static extern bool SetInformationJobObject(IntPtr job,int info,ref Limits limits,int length);
    [DllImport("kernel32.dll")] static extern bool AssignProcessToJobObject(IntPtr job,IntPtr process);
    static IntPtr job;
    public static bool Own(Process child) {
        if(job==IntPtr.Zero) {
            job=CreateJobObject(IntPtr.Zero,null);
            var limits=new Limits { flags=0x2000 };
            if(job==IntPtr.Zero || !SetInformationJobObject(job,9,ref limits,Marshal.SizeOf(limits))) {
                job=IntPtr.Zero; return false;
            }
        }
        return AssignProcessToJobObject(job,child.Handle);
    }
    [STAThread] static void Main(string[] args) {
        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);
        bool owner;
        using(var mutex=new System.Threading.Mutex(true,@"Local\CodexRemoteWindows060",out owner)) {
            if(!owner){MessageBox.Show("Codex 远程已在运行，请从任务栏打开。","Codex 远程");return;}
            using(var form=new RemoteForm()){
#if PREVIEW
                if(args.Length>0){form.Preview(args[0]);return;}
#endif
                Application.Run(form);
            }
        }
    }
}

class RemoteForm : Form {
    static Color Green=Color.FromArgb(13,102,82), Ink=Color.FromArgb(18,44,40),
        Gray=Color.FromArgb(80,101,96), Paper=Color.FromArgb(244,248,246),
        Mint=Color.FromArgb(224,245,235), Border=Color.FromArgb(216,228,223);
    Label title,info,modeText,tag,auxiliary;
    Button main,secondary,privateButton,quickButton;
    PictureBox tile;
    Process process;
    bool usePrivate;
    string state="idle",challenge="",link="";
    DateTime deadline;
    Timer timer=new Timer();
    string root=AppDomain.CurrentDomain.BaseDirectory;
    static Font Face(float size,bool bold) {
        return new Font("Microsoft YaHei UI",size,bold?FontStyle.Bold:FontStyle.Regular,GraphicsUnit.Pixel);
    }
    Label TextAt(string s,int x,int y,int w,int h,int font,Color color,bool bold=false) {
        var l=new Label {Bounds=new Rectangle(x,y,w,h),Text=s,Font=Face(font,bold),
            ForeColor=color,TextAlign=ContentAlignment.MiddleCenter,UseMnemonic=false};
        Controls.Add(l);return l;
    }
    Button ActionAt(string text,int x,int y,int w,int h,Action click) {
        var b=new Button {Text=text,Bounds=new Rectangle(x,y,w,h),Font=Face(14,true),
            BackColor=Color.White,ForeColor=Green,FlatStyle=FlatStyle.Flat,Cursor=Cursors.Hand};
        b.FlatAppearance.BorderSize=0;
        b.Click+=delegate { click(); };
        Controls.Add(b);return b;
    }
    public RemoteForm() {
        AutoScaleMode=AutoScaleMode.None;
        ClientSize=new Size(464,612);BackColor=Paper;FormBorderStyle=FormBorderStyle.FixedSingle;
        MaximizeBox=false;StartPosition=FormStartPosition.CenterScreen;Text="Codex 远程";
        Icon=Icon.ExtractAssociatedIcon(Application.ExecutablePath);
        DoubleBuffered=true;
        Controls.Add(new PictureBox {Bounds=new Rectangle(26,20,37,37),Image=Icon.ToBitmap(),SizeMode=PictureBoxSizeMode.Zoom});
        TextAt("Codex 远程",73,17,162,40,20,Ink,true).TextAlign=ContentAlignment.MiddleLeft;
        tag=TextAt("未连接",309,23,128,30,13,Gray,true);
        quickButton=ActionAt("临时连接",26,77,204,38,delegate { Choose(false); });
        privateButton=ActionAt("Tailscale 私有连接",234,77,204,38,delegate { Choose(true); });
        tile=new PictureBox {Bounds=new Rectangle(103,128,258,258),BackColor=Color.White};
        Controls.Add(tile);
        title=TextAt("",16,391,432,37,21,Ink,true);
        info=TextAt("",22,432,420,49,14,Gray);
        auxiliary=TextAt("",20,478,424,23,12,Green,true);
        main=ActionAt("",26,511,412,46,Primary);
        main.BackColor=Green;main.ForeColor=Color.White;main.Font=Face(16,true);
        secondary=ActionAt("",26,511,172,46,Secondary);
        modeText=TextAt("",20,569,324,25,12,Gray);
        modeText.TextAlign=ContentAlignment.MiddleLeft;
        var help=ActionAt("使用帮助",345,566,99,31,delegate { Open("https://github.com/hopper9527/zeus-gpt-remote/blob/main/docs/installer.md"); });
        help.BackColor=Paper;help.Font=Face(13,true);
        timer.Interval=500;
        timer.Tick+=delegate {
            if(state=="qr" || state=="confirm") {
                int n=Math.Max(0,(int)Math.Ceiling((deadline-DateTime.UtcNow).TotalSeconds));
                auxiliary.Text=state=="qr"?n+" 秒后自动更换二维码":"剩余 "+n+" 秒 · 仅允许你自己的手机";
            }
        };
        timer.Start();
        FormClosed+=delegate { timer.Dispose();Stop(); };
        Choose(false);
    }
    void Choose(bool priv) {
        usePrivate=priv;
        var a=priv?privateButton:quickButton;
        var b=priv?quickButton:privateButton;
        a.BackColor=Ink;a.ForeColor=Color.White;b.BackColor=Color.White;b.ForeColor=Gray;
        modeText.Text=priv?"私有网络   /   两端需要 Tailscale":"临时 HTTPS   /   由 Cloudflare 转发";
        Render("idle","手机连接这台电脑",priv?
            "请在手机和电脑上登录同一 Tailscale 账号。\n首次使用可能需要允许 Serve 和 HTTPS。":
            "启动后生成临时公网地址，流量经过 Cloudflare。\n需在此电脑确认，手机才能查看对话和操作项目。");
    }
    void Open(string url) {
        try { Process.Start(new ProcessStartInfo(url){UseShellExecute=true}); }
        catch { MessageBox.Show("请使用系统浏览器打开链接。"); }
    }
    void Render(string next,string heading,string details,string data="") {
        state=next;title.Text=heading;info.Text=details;
        bool idle=next=="idle"||next=="error";
        bool dual=next=="confirm"||next=="qr"||next=="authorize";
        quickButton.Enabled=privateButton.Enabled=idle;
        (usePrivate?privateButton:quickButton).BackColor=idle?Ink:Mint;
        main.Bounds=dual?new Rectangle(206,511,232,46):new Rectangle(26,511,412,46);
        main.Enabled=secondary.Enabled=true;secondary.Visible=dual;
        secondary.Text=next=="confirm"?"拒绝":"停止连接";
        main.Text=idle?(next=="error"?"重试":"启动远程控制"):next=="confirm"?"允许连接":next=="qr"?"刷新二维码":
            next=="authorize"?"打开授权页面":"停止连接";
        tag.Text=idle?"未连接":next=="connected"?"已连接  1 台手机":next=="qr"?"等待扫码":next=="confirm"?"等待确认":
            next=="authorize"?"等待授权":"连接中";
        tag.BackColor=idle?Border:Mint;tag.ForeColor=idle?Gray:Green;
        auxiliary.Text=next=="idle"?"请先在桌面版 Codex 完成一次对话":next=="connected"?"关闭本窗口也会断开连接":
            next=="qr"?"120 秒后自动更换二维码":next=="confirm"?"核对无误后再允许连接":"";
        deadline=DateTime.UtcNow.AddSeconds(120);
        Image prev=tile.Image;tile.Image=Art(next,data);if(prev!=null)prev.Dispose();
    }
    static Bitmap Art(string phase,string data) {
        var bmp=new Bitmap(258,258);
        using(var g=Graphics.FromImage(bmp)) {
            g.Clear(Color.White);
            if(phase=="qr"){
                var rows=data.Split('/');
                int size=rows.Length,scale=258/(size+8),margin=(258-size*scale)/2;
                for(int y=0;y<size;y++)for(int x=0;x<size;x++)
                    if(rows[y][x]=='1')g.FillRectangle(Brushes.Black,margin+x*scale,margin+y*scale,scale,scale);
                return bmp;
            }
            g.Clear(Paper);
            g.SmoothingMode=SmoothingMode.AntiAlias;
            using(var pen=new Pen(Ink,4))
            using(var accent=new Pen(Green,4))
            using(var fill=new SolidBrush(Mint))
            using(var dark=new SolidBrush(Ink))
            using(var green=new SolidBrush(Green))
            using(var centered=new StringFormat {Alignment=StringAlignment.Center,LineAlignment=StringAlignment.Center}){
                pen.StartCap=pen.EndCap=accent.StartCap=accent.EndCap=LineCap.Round;
                g.FillEllipse(fill,19,19,220,220);
                if(phase=="confirm"){
                    using(var f=Face(15,true))g.DrawString("核对手机确认码",f,green,new RectangleF(0,65,258,40),centered);
                    using(var f=new Font("Consolas",43,FontStyle.Bold,GraphicsUnit.Pixel))
                        g.DrawString(data.Insert(3," "),f,dark,new RectangleF(0,100,258,65),centered);
                    return bmp;
                }
                if(phase=="connected"){
                    g.FillEllipse(green,72,72,114,114);
                    using(var p=new Pen(Color.White,8))g.DrawLines(p,new Point[]{new Point(101,129),new Point(122,150),new Point(160,108)});
                    return bmp;
                }
                if(phase=="error"){
                    using(var f=Face(68,true))g.DrawString("!",f,dark,new RectangleF(0,0,258,246),centered);
                    return bmp;
                }
                g.FillRectangle(Brushes.White,40,76,143,91);g.DrawRectangle(pen,40,76,143,91);
                g.DrawLine(pen,26,177,193,177);
                g.DrawLines(accent,new Point[]{new Point(65,108),new Point(77,120),new Point(65,132)});
                g.DrawLine(accent,90,132,112,132);
                g.FillRectangle(Brushes.White,157,106,60,94);g.DrawRectangle(pen,157,106,60,94);
                g.DrawLine(pen,182,190,192,190);
                g.FillEllipse(green,177,139,20,20);g.FillEllipse(Brushes.White,183,145,8,8);
                g.DrawArc(accent,180,56,56,56,280,70);g.DrawArc(accent,190,66,36,36,280,70);
            }
        }
        return bmp;
    }
    void Primary() {
        if(state=="idle"||state=="error"){Start();return;}
        if(state=="authorize"){Open(link);return;}
        if(state=="confirm"){Send("accept:"+challenge);main.Enabled=secondary.Enabled=false;return;}
        if(state=="qr"){Send("refresh");return;}
        Stop();Choose(usePrivate);
    }
    void Secondary() {
        if(state=="confirm"){Send("deny:"+challenge);return;}
        Stop();Choose(usePrivate);
    }
    void Send(string command) {
        try { if(process!=null)process.StandardInput.WriteLine(command); } catch(IOException) {} catch(InvalidOperationException){}
    }
    void Stop() {
        Process old=process;if(old==null)return;
        Send("stop");process=null;
        try {if(!old.WaitForExit(2200))old.Kill();} catch(InvalidOperationException){}
        old.Dispose();
    }
    void Post(Process p,string line) {
        if(IsDisposed || !IsHandleCreated)return;
        try { BeginInvoke((Action)delegate {if(process==p)HandleLine(line);}); } catch(InvalidOperationException){}
    }
    void HandleLine(string line) {
        string[] parts=line.Split(new[]{'|'},2);
        string value=parts.Length==2?parts[1]:"";
        switch(parts[0]){
            case "starting":Render("loading","正在准备本机服务","正在检查项目文件和本机权限。");break;
            case "connecting":Render("loading","正在建立安全连接","请稍候，二维码将在这里显示。");break;
            case "authorize":
                if(value.StartsWith("https://login.tailscale.com/",StringComparison.Ordinal)){
                    link=value;Render("authorize","允许 Tailscale Serve","在浏览器中确认自己的网络并开启 HTTPS。\n只需允许 Serve，不要开启 Funnel。");
                }break;
            case "qr":Render("qr","用手机相机扫描二维码","请用手机系统浏览器打开链接。\n不要分享二维码或发送截图。",value);break;
            case "confirm":
                var pair=value.Split(':');
                if(pair.Length==2 && pair[1].Length==6){
                    challenge=pair[0];Render("confirm","是你正在扫码吗？","仅当两边数字相同时才允许连接。\n允许后，手机可以读取对话并让 Codex 操作文件。",pair[1]);
                }break;
            case "approved":Render("loading","已允许连接","请等待手机浏览器进入会话列表。");break;
            case "connected":Render("connected","手机已连接","现在可以在手机上查看会话和发送任务。\n连接最长 8 小时，请保持电脑在线并避免休眠。");break;
            case "expired":Stop();Choose(usePrivate);title.Text="连接已到期";break;
            case "error":Stop();Render("error","暂时无法连接",value);break;
            case "exit":Stop();Render("error","连接已断开","请确认网络和桌面版 Codex 正常后重试。");break;
        }
    }
    void Start() {
        Stop();
        Render("loading","正在检查电脑","正在查找桌面版 Codex 和会话记录。");
        try {
            var p=new Process();
            p.StartInfo=new ProcessStartInfo(Path.Combine(root,@"bin\node.exe"),@"windows-deployment\launcher.cjs"+(usePrivate?" --private":"")){
                UseShellExecute=false,WorkingDirectory=root,CreateNoWindow=true,RedirectStandardInput=true,
                RedirectStandardOutput=true,RedirectStandardError=true,StandardOutputEncoding=new UTF8Encoding(false)
            };
            p.StartInfo.EnvironmentVariables.Remove("NODE_OPTIONS");
            p.StartInfo.EnvironmentVariables.Remove("NODE_PATH");
            p.OutputDataReceived+=delegate(object sender,DataReceivedEventArgs e){Post(p,e.Data??"exit|");};
            p.ErrorDataReceived+=delegate{};
            p.Start();process=p;
            if(!Program.Own(p)){p.Kill();throw new InvalidOperationException();}
            p.BeginOutputReadLine();p.BeginErrorReadLine();
        }catch{Stop();Render("error","启动失败","请确认安装完整，并以当前普通用户身份打开。");}
    }
#if PREVIEW
    public void Preview(string file) {
        if(File.Exists(file+".matrix"))HandleLine("qr|"+File.ReadAllText(file+".matrix").Trim());
        if(file.Contains("confirm"))HandleLine("confirm|fixture:286713");
        if(file.Contains("connected"))HandleLine("connected|");
        Opacity=0; ShowInTaskbar=false; Show(); Application.DoEvents();
        using(var bitmap=new Bitmap(Width,Height)){
            DrawToBitmap(bitmap,new Rectangle(0,0,Width,Height));
            bitmap.Save(file,System.Drawing.Imaging.ImageFormat.Png);
        }
    }
#endif
}
